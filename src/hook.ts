import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RedactionEvent } from "./types.js";
import { SecretVault } from "./vault.js";

export type HookStage = "pre-push" | "pre-commit";

export interface HookFinding {
  filePath: string;
  reason: "backup_file" | "secret_pattern";
  category: string;
  label: string;
  occurrences: number;
  sampleMasked: string;
}

export interface HookCheckResult {
  ok: boolean;
  stage: HookStage;
  scannedFiles: number;
  findings: HookFinding[];
}

export interface HookInstallResult {
  hookPath: string;
  stage: HookStage;
}

export interface HookUninstallResult {
  removed: boolean;
  hookPath: string;
}

const HOOK_START = "# >>> agentshunt-guard >>>";
const HOOK_END = "# <<< agentshunt-guard <<<";

const PRECISE_PATTERN_PRECHECK =
  /PRIVATE KEY-----|\bsk-ant-[a-zA-Z0-9_-]{20,}|\bsk-(?:proj-|svcacct-|admin-)?[a-zA-Z0-9_-]{24,}|\b(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{16,}|\bAKIA[0-9A-Z]{16}\b|\b(?:ghp_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,}|gho_[a-zA-Z0-9]{30,})|\bxox[baprs]-[0-9A-Za-z-]{16,}|\bAIza[0-9A-Za-z_-]{30,}|\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\\?\/\\?\/|\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\./;

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 25 * 1024 * 1024
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? ""
  };
}

function resolveHooksDir(cwd: string): string {
  const res = runGit(cwd, ["rev-parse", "--git-path", "hooks"]);
  if (!res.ok || !res.stdout.trim()) {
    throw new Error(
      `Not inside a Git repository: ${path.resolve(cwd)}. Run this command inside a Git project.`
    );
  }
  const raw = res.stdout.trim();
  return path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
}

function escapePosixSingleQuote(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function buildHookBlock(stage: HookStage, cliPath?: string): string {
  const lines: string[] = [HOOK_START];
  if (cliPath) {
    const posixPath = cliPath.replace(/\\/g, "/");
    lines.push(`node '${escapePosixSingleQuote(posixPath)}' hook run --stage ${stage}`);
  } else {
    lines.push(`if command -v agentshunt >/dev/null 2>&1; then`);
    lines.push(`  agentshunt hook run --stage ${stage}`);
    lines.push(`elif [ -x "./node_modules/.bin/agentshunt" ]; then`);
    lines.push(`  ./node_modules/.bin/agentshunt hook run --stage ${stage}`);
    lines.push(`else`);
    lines.push(`  npx --yes agentshunt hook run --stage ${stage}`);
    lines.push(`fi`);
  }
  lines.push(HOOK_END);
  return lines.join("\n");
}

function stripHookBlock(content: string): { stripped: string; hadBlock: boolean } {
  const normalized = content.replace(/\r\n/g, "\n");
  const startIdx = normalized.indexOf(HOOK_START);
  const endIdx = normalized.indexOf(HOOK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { stripped: normalized, hadBlock: false };
  }
  const before = normalized.slice(0, startIdx).replace(/\n+$/, "");
  const after = normalized.slice(endIdx + HOOK_END.length).replace(/^\n+/, "");
  const joined = [before, after].filter((part) => part.length > 0).join("\n\n");
  return { stripped: joined ? `${joined}\n` : "", hadBlock: true };
}

export function installGitHook(options?: {
  cwd?: string;
  stage?: HookStage;
  cliPath?: string;
}): HookInstallResult {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const stage: HookStage = options?.stage ?? "pre-push";
  const hooksDir = resolveHooksDir(cwd);
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, stage);
  const block = buildHookBlock(stage, options?.cliPath);

  let nextContent: string;
  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, "utf8");
    const { stripped } = stripHookBlock(existing);
    const trimmed = stripped.trimEnd();
    if (!trimmed) {
      nextContent = `#!/bin/sh\nset -e\n\n${block}\n`;
    } else {
      nextContent = `${trimmed}\n\n${block}\n`;
    }
  } else {
    nextContent = `#!/bin/sh\nset -e\n\n${block}\n`;
  }

  fs.writeFileSync(hookPath, nextContent, "utf8");
  try {
    fs.chmodSync(hookPath, 0o755);
  } catch {
    // Windows filesystems may ignore POSIX mode bits
  }

  return { hookPath, stage };
}

export function uninstallGitHook(options?: {
  cwd?: string;
  stage?: HookStage;
}): HookUninstallResult {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const stage: HookStage = options?.stage ?? "pre-push";
  const hooksDir = resolveHooksDir(cwd);
  const hookPath = path.join(hooksDir, stage);

  if (!fs.existsSync(hookPath)) {
    return { removed: false, hookPath };
  }

  const existing = fs.readFileSync(hookPath, "utf8");
  const { stripped, hadBlock } = stripHookBlock(existing);
  if (!hadBlock) {
    return { removed: false, hookPath };
  }

  const meaningfulLines = stripped
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== "#!/bin/sh" && line !== "set -e");

  if (meaningfulLines.length === 0) {
    fs.unlinkSync(hookPath);
  } else {
    fs.writeFileSync(hookPath, stripped, "utf8");
  }

  return { removed: true, hookPath };
}

function scanTextLinesForSecrets(
  filePath: string,
  lines: string[],
  findings: HookFinding[]
): void {
  const vault = new SecretVault();
  const fileEvents = new Map<string, RedactionEvent>();

  for (const line of lines) {
    if (!line || line.length > 200_000) continue;
    if (line.includes("agentshunt-allow") || line.includes("__SHUNT_SECRET_")) continue;
    if (!PRECISE_PATTERN_PRECHECK.test(line)) continue;
    vault.redactString(line, { redactEnv: false, redactPatterns: true }, fileEvents);
  }

  const byCategory = new Map<
    string,
    { category: string; label: string; occurrences: number; sampleMasked: string }
  >();
  for (const ev of fileEvents.values()) {
    const existing = byCategory.get(ev.category);
    if (existing) {
      existing.occurrences += ev.outboundCount;
    } else {
      byCategory.set(ev.category, {
        category: ev.category,
        label: ev.label,
        occurrences: ev.outboundCount,
        sampleMasked: ev.maskedPreview
      });
    }
  }

  for (const entry of byCategory.values()) {
    findings.push({
      filePath,
      reason: "secret_pattern",
      category: entry.category,
      label: entry.label,
      occurrences: entry.occurrences,
      sampleMasked: entry.sampleMasked
    });
  }
}

function parseAddedLinesByFile(diffOutput: string): Map<string, string[]> {
  const addedByFile = new Map<string, string[]>();
  let currentFile: string | null = null;

  for (const rawLine of diffOutput.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice("+++ b/".length).trim();
      if (!addedByFile.has(currentFile)) {
        addedByFile.set(currentFile, []);
      }
      continue;
    }
    if (rawLine.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }
    if (
      currentFile &&
      rawLine.startsWith("+") &&
      !rawLine.startsWith("+++")
    ) {
      addedByFile.get(currentFile)!.push(rawLine.slice(1));
    }
  }

  return addedByFile;
}

export function runGitHookCheck(options?: {
  cwd?: string;
  stage?: HookStage;
}): HookCheckResult {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const stage: HookStage = options?.stage ?? "pre-push";
  // Verify inside a git repository
  resolveHooksDir(cwd);

  const findings: HookFinding[] = [];
  const scannedFilesSet = new Set<string>();
  const addedByFile = new Map<string, string[]>();

  const collectDiff = (diffArgs: string[]): void => {
    const diffRes = runGit(cwd, diffArgs);
    if (!diffRes.ok || !diffRes.stdout) return;
    const parsed = parseAddedLinesByFile(diffRes.stdout);
    for (const [file, lines] of parsed.entries()) {
      scannedFilesSet.add(file);
      const existing = addedByFile.get(file);
      if (existing) existing.push(...lines);
      else addedByFile.set(file, [...lines]);
    }
  };

  // Always inspect staged changes
  const stagedNames = runGit(cwd, ["diff", "--cached", "--name-only", "--diff-filter=ACMR"]);
  if (stagedNames.ok) {
    for (const name of stagedNames.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      scannedFilesSet.add(name);
    }
  }
  collectDiff(["diff", "--cached", "-U0", "--no-color"]);

  if (stage === "pre-push") {
    const upstream = runGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    if (upstream.ok && upstream.stdout.trim()) {
      collectDiff(["diff", `${upstream.stdout.trim()}..HEAD`, "-U0", "--no-color"]);
    } else {
      const hasParent = runGit(cwd, ["rev-parse", "--verify", "HEAD~1"]);
      if (hasParent.ok) {
        collectDiff(["diff", "HEAD~1..HEAD", "-U0", "--no-color"]);
      } else {
        const tracked = runGit(cwd, ["ls-files"]);
        if (tracked.ok) {
          for (const rel of tracked.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
            scannedFilesSet.add(rel);
            const full = path.join(cwd, rel);
            try {
              const stat = fs.statSync(full);
              if (stat.isFile() && stat.size <= 5 * 1024 * 1024) {
                const content = fs.readFileSync(full, "utf8");
                addedByFile.set(rel, content.split(/\r?\n/));
              }
            } catch {
              // Skip unreadable files
            }
          }
        }
      }
    }

    // Check tracked files for accidental .agentshunt.bak backups
    const trackedAll = runGit(cwd, ["ls-files"]);
    if (trackedAll.ok) {
      for (const rel of trackedAll.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        if (rel.endsWith(".agentshunt.bak")) {
          scannedFilesSet.add(rel);
        }
      }
    }
  }

  for (const file of scannedFilesSet) {
    if (file.endsWith(".agentshunt.bak")) {
      findings.push({
        filePath: file,
        reason: "backup_file",
        category: "BACKUP",
        label: "AgentShunt Backup File",
        occurrences: 1,
        sampleMasked: path.basename(file)
      });
    }
  }

  for (const [file, lines] of addedByFile.entries()) {
    if (file.endsWith(".agentshunt.bak")) continue;
    scanTextLinesForSecrets(file, lines, findings);
  }

  return {
    ok: findings.length === 0,
    stage,
    scannedFiles: scannedFilesSet.size,
    findings
  };
}

export function formatHookResultTerminal(result: HookCheckResult): string {
  const stageLabel = result.stage === "pre-commit" ? "PRE COMMIT" : "PRE PUSH";
  if (result.ok) {
    return [
      "",
      `  AgentShunt Git Guard (${stageLabel}): PASS`,
      `  Scanned ${result.scannedFiles} file(s). No leaked secrets or backup files detected.`,
      ""
    ].join("\n");
  }

  const lines: string[] = [
    "",
    `  AgentShunt Git Guard (${stageLabel}): BLOCKED`,
    `  Found ${result.findings.length} security issue(s) across ${result.scannedFiles} scanned file(s):`,
    ""
  ];

  for (const f of result.findings) {
    if (f.reason === "backup_file") {
      lines.push(
        `    [BACKUP] ${f.filePath}: remove tracked .agentshunt.bak backup file before pushing`
      );
    } else {
      lines.push(
        `    [SECRET] ${f.filePath}: ${f.label} (${f.category}), ${f.occurrences} hit(s) (sample: ${f.sampleMasked})`
      );
    }
  }

  lines.push(
    "",
    "  Fix: scrub transcripts with `npx agentshunt scrub <file> --write` or add `agentshunt-allow` on intentional synthetic test lines.",
    "  GitHub & updates: https://github.com/Smartkamel/agentshunt",
    ""
  );

  return lines.join("\n");
}
