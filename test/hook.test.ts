import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatHookResultTerminal,
  installGitHook,
  runGitHookCheck,
  uninstallGitHook
} from "../src/hook.js";

function initTempGitRepo(): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-hook-"));
  const run = (args: string[]) => {
    const res = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  };
  run(["init"]);
  run(["config", "user.email", "dev@example.com"]);
  run(["config", "user.name", "Test Dev"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Temp Repo\n", "utf8");
  run(["add", "README.md"]);
  run(["commit", "-m", "Initial commit"]);
  return repoDir;
}

describe("Local Git Guard Hook (agentshunt hook)", () => {
  test("installGitHook is idempotent with LF endings and uninstallGitHook restores existing hooks", () => {
    const repoDir = initTempGitRepo();
    try {
      const first = installGitHook({ cwd: repoDir, stage: "pre-push" });
      expect(fs.existsSync(first.hookPath)).toBe(true);
      const raw1 = fs.readFileSync(first.hookPath, "utf8");
      expect(raw1.includes("\r\n")).toBe(false);
      expect(raw1).toContain("# >>> agentshunt-guard >>>");
      expect(raw1).toContain("hook run --stage pre-push");

      // Preserve a custom user line when reinstalling and uninstalling
      fs.appendFileSync(first.hookPath, "echo custom-user-hook\n", "utf8");
      installGitHook({ cwd: repoDir, stage: "pre-push" });
      const raw2 = fs.readFileSync(first.hookPath, "utf8");
      expect(raw2.match(/# >>> agentshunt-guard >>>/g)?.length).toBe(1);
      expect(raw2).toContain("echo custom-user-hook");

      const un = uninstallGitHook({ cwd: repoDir, stage: "pre-push" });
      expect(un.removed).toBe(true);
      expect(fs.existsSync(first.hookPath)).toBe(true);
      const raw3 = fs.readFileSync(first.hookPath, "utf8");
      expect(raw3).not.toContain("# >>> agentshunt-guard >>>");
      expect(raw3).toContain("echo custom-user-hook");
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("runGitHookCheck blocks staged backup files and secrets while honoring agentshunt-allow", () => {
    const repoDir = initTempGitRepo();
    const syntheticStripe = ["sk", "live", "hookguard998877665544332211"].join("_");
    try {
      // Clean state passes
      const cleanRes = runGitHookCheck({ cwd: repoDir, stage: "pre-commit" });
      expect(cleanRes.ok).toBe(true);
      expect(formatHookResultTerminal(cleanRes)).toContain("PASS");

      // Stage a .agentshunt.bak file and a file with an unallowed secret
      fs.writeFileSync(path.join(repoDir, "session.jsonl.agentshunt.bak"), "backup\n", "utf8");
      fs.writeFileSync(
        path.join(repoDir, "notes.txt"),
        `leak=${syntheticStripe}\n`,
        "utf8"
      );
      spawnSync("git", ["add", "session.jsonl.agentshunt.bak", "notes.txt"], {
        cwd: repoDir,
        encoding: "utf8"
      });

      const blockedRes = runGitHookCheck({ cwd: repoDir, stage: "pre-commit" });
      expect(blockedRes.ok).toBe(false);
      expect(blockedRes.findings.some((f) => f.reason === "backup_file")).toBe(true);
      expect(
        blockedRes.findings.some(
          (f) => f.reason === "secret_pattern" && f.category === "STRIPE"
        )
      ).toBe(true);
      const formatted = formatHookResultTerminal(blockedRes);
      expect(formatted).toContain("BLOCKED");
      expect(formatted).not.toContain(syntheticStripe);

      // Remove backup and mark synthetic line with agentshunt-allow
      spawnSync("git", ["reset", "HEAD", "session.jsonl.agentshunt.bak"], {
        cwd: repoDir,
        encoding: "utf8"
      });
      fs.unlinkSync(path.join(repoDir, "session.jsonl.agentshunt.bak"));
      fs.writeFileSync(
        path.join(repoDir, "notes.txt"),
        `leak=${syntheticStripe} # agentshunt-allow\n`,
        "utf8"
      );
      spawnSync("git", ["add", "notes.txt"], { cwd: repoDir, encoding: "utf8" });

      const allowedRes = runGitHookCheck({ cwd: repoDir, stage: "pre-commit" });
      expect(allowedRes.ok).toBe(true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
