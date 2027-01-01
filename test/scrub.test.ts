import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatScrubReportTerminal,
  scrubLogs
} from "../src/scrub.js";
import { AGENTSHUNT_VERSION } from "../src/version.js";

function makeSyntheticSecrets() {
  return {
    stripe: ["sk", "live", "scrub9948127731aBcDeFgH9921"].join("_"),
    openai: ["sk", "proj", "scrubTestKey998877665544332211aabb"].join("-"),
    dbUrl: ["postgres://admin:SuperSecretPass99", "db.internal:5432/prod"].join("@"),
    jwt: [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiJ1c2VyXzEyMzQ1NiIsInJvbGUiOiJhZG1pbiJ9",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
    ].join("."),
    pem: [
      "-----BEGIN RSA " + "PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw321testkeydata",
      "-----END RSA " + "PRIVATE KEY-----"
    ].join("\n")
  };
}

function createFixtureDir(): {
  rootDir: string;
  dirtyFile: string;
  cleanFile: string;
  secrets: ReturnType<typeof makeSyntheticSecrets>;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-scrub-"));
  const subDir = path.join(rootDir, "proj-alpha");
  fs.mkdirSync(subDir, { recursive: true });

  const secrets = makeSyntheticSecrets();
  const dirtyFile = path.join(subDir, "session-dirty.jsonl");
  const cleanFile = path.join(subDir, "session-clean.jsonl");

  const dirtyLines = [
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-30T10:00:00.000Z",
      message: {
        role: "user",
        content: `Debug env: STRIPE=${secrets.stripe} and JSON={"openai":"${secrets.openai}"}`
      }
    }),
    JSON.stringify({
      type: "tool_result",
      timestamp: "2026-12-30T10:01:00.000Z",
      output: {
        dsn: secrets.dbUrl,
        token: secrets.jwt,
        pemBlock: secrets.pem
      }
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-30T10:02:00.000Z",
      message: { role: "assistant", content: "No secrets on this line." }
    })
  ];

  const cleanLines = [
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-30T11:00:00.000Z",
      message: { role: "assistant", content: "Completely clean session log." }
    })
  ];

  fs.writeFileSync(dirtyFile, dirtyLines.join("\n") + "\n", "utf8");
  fs.writeFileSync(cleanFile, cleanLines.join("\n") + "\n", "utf8");

  return { rootDir, dirtyFile, cleanFile, secrets };
}

describe("Offline Transcript Scrubber (agentshunt scrub)", () => {
  test("dry run default reports dominant patterns and per file counts without touching disk", () => {
    const { rootDir, dirtyFile, cleanFile, secrets } = createFixtureDir();
    const originalDirty = fs.readFileSync(dirtyFile, "utf8");
    const originalClean = fs.readFileSync(cleanFile, "utf8");

    try {
      const report = scrubLogs(rootDir);
      expect(report.mode).toBe("dry-run");
      expect(report.scannedFiles).toBe(2);
      expect(report.filesWithSecrets).toBe(1);
      expect(report.filesWritten).toBe(0);
      expect(report.totalRedactions).toBe(5);
      expect(report.totalModifiedLines).toBe(2);

      const dirtyEntry = report.files.find((f) => f.filePath === dirtyFile);
      expect(dirtyEntry).toBeDefined();
      expect(dirtyEntry?.written).toBe(false);
      expect(dirtyEntry?.redactedOccurrences).toBe(5);
      expect(dirtyEntry?.categories["STRIPE"]).toBe(1);
      expect(dirtyEntry?.categories["OPENAI"]).toBe(1);
      expect(dirtyEntry?.categories["DBURL"]).toBe(1);
      expect(dirtyEntry?.categories["JWT"]).toBe(1);
      expect(dirtyEntry?.categories["PEM"]).toBe(1);
      expect(dirtyEntry?.sha256Before).not.toBe(dirtyEntry?.sha256After);

      // Originals must remain byte for byte identical
      expect(fs.readFileSync(dirtyFile, "utf8")).toBe(originalDirty);
      expect(fs.readFileSync(cleanFile, "utf8")).toBe(originalClean);

      const terminal = formatScrubReportTerminal(report);
      expect(terminal).toContain("DRY RUN PREVIEW");
      expect(terminal).toContain("[DRY RUN]");
      expect(terminal).toContain("--output-dir");
      expect(terminal).not.toContain(secrets.stripe);
      expect(terminal).not.toContain(secrets.openai);
      expect(terminal).not.toContain(secrets.dbUrl);
      expect(terminal).not.toContain(secrets.jwt);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("copy mode (--output-dir) writes valid sanitized copies and verifiable manifest without mutating originals", () => {
    const { rootDir, dirtyFile, cleanFile, secrets } = createFixtureDir();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-scrub-out-"));
    const originalDirty = fs.readFileSync(dirtyFile, "utf8");
    const originalClean = fs.readFileSync(cleanFile, "utf8");

    try {
      const report = scrubLogs(rootDir, { outputDir: outDir });
      expect(report.mode).toBe("copy");
      expect(report.filesWritten).toBe(2);
      expect(report.manifestPath).toBe(path.join(outDir, "scrub-manifest.json"));
      expect(fs.existsSync(report.manifestPath!)).toBe(true);

      // Original files must never be modified
      expect(fs.readFileSync(dirtyFile, "utf8")).toBe(originalDirty);
      expect(fs.readFileSync(cleanFile, "utf8")).toBe(originalClean);

      const copiedDirty = path.join(outDir, "proj-alpha", "session-dirty.jsonl");
      const copiedClean = path.join(outDir, "proj-alpha", "session-clean.jsonl");
      expect(fs.existsSync(copiedDirty)).toBe(true);
      expect(fs.existsSync(copiedClean)).toBe(true);

      // Clean file copied verbatim
      expect(fs.readFileSync(copiedClean, "utf8")).toBe(originalClean);

      // Scrubbed file contains zero raw secrets and every line parses as valid JSON
      const scrubbedText = fs.readFileSync(copiedDirty, "utf8");
      expect(scrubbedText).not.toContain(secrets.stripe);
      expect(scrubbedText).not.toContain(secrets.openai);
      expect(scrubbedText).not.toContain(secrets.dbUrl);
      expect(scrubbedText).not.toContain(secrets.jwt);
      expect(scrubbedText).not.toContain("MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn");
      expect(scrubbedText).toContain("__SHUNT_SECRET_STRIPE_01__");
      expect(scrubbedText).toContain("__SHUNT_SECRET_PEM_01__");

      const lines = scrubbedText.trim().split("\n");
      expect(lines.length).toBe(3);
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }

      // Manifest is valid JSON matching returned report
      const manifest = JSON.parse(fs.readFileSync(report.manifestPath!, "utf8"));
      expect(manifest.totalRedactions).toBe(5);
      expect(manifest.filesWithSecrets).toBe(1);

      // Idempotence: re-scanning sanitized outputDir finds 0 remaining secrets
      const rescan = scrubLogs(outDir);
      expect(rescan.totalRedactions).toBe(0);
      expect(rescan.filesWithSecrets).toBe(0);

      // dirtyOnly mode writes only files containing secrets
      const dirtyOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-dirty-only-"));
      try {
        const dirtyReport = scrubLogs(rootDir, {
          outputDir: dirtyOutDir,
          dirtyOnly: true
        });
        expect(dirtyReport.filesWritten).toBe(1);
        expect(fs.existsSync(path.join(dirtyOutDir, "proj-alpha", "session-dirty.jsonl"))).toBe(true);
        expect(fs.existsSync(path.join(dirtyOutDir, "proj-alpha", "session-clean.jsonl"))).toBe(false);
      } finally {
        fs.rmSync(dirtyOutDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("in place mode (--write) creates .agentshunt.bak backups, leaves clean files untouched, and preserves original backup on re-run", () => {
    const { rootDir, dirtyFile, cleanFile, secrets } = createFixtureDir();
    const originalDirty = fs.readFileSync(dirtyFile, "utf8");
    const originalClean = fs.readFileSync(cleanFile, "utf8");

    try {
      const first = scrubLogs(rootDir, { write: true });
      expect(first.mode).toBe("in-place");
      expect(first.filesWritten).toBe(1);
      expect(first.totalRedactions).toBe(5);

      const bakPath = `${dirtyFile}.agentshunt.bak`;
      const cleanBakPath = `${cleanFile}.agentshunt.bak`;
      expect(fs.existsSync(bakPath)).toBe(true);
      expect(fs.existsSync(cleanBakPath)).toBe(false);
      expect(fs.readFileSync(bakPath, "utf8")).toBe(originalDirty);
      expect(fs.readFileSync(cleanFile, "utf8")).toBe(originalClean);

      const updatedDirty = fs.readFileSync(dirtyFile, "utf8");
      expect(updatedDirty).not.toContain(secrets.stripe);
      for (const line of updatedDirty.trim().split("\n")) {
        expect(() => JSON.parse(line)).not.toThrow();
      }

      // Second --write run finds 0 hits and preserves original .agentshunt.bak
      const second = scrubLogs(rootDir, { write: true });
      expect(second.totalRedactions).toBe(0);
      expect(second.filesWritten).toBe(0);
      expect(fs.readFileSync(bakPath, "utf8")).toBe(originalDirty);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("supports --env custom secrets, --privacy anonymization, and rejects unsafe flag combinations", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-scrub-env-"));
    const customToken = "custom_webhook_token_99887766554433";
    fs.writeFileSync(path.join(tmpDir, ".env"), `MY_WEBHOOK_SECRET=${customToken}\n`, "utf8");
    const logFile = path.join(tmpDir, "session.jsonl");
    fs.writeFileSync(
      logFile,
      JSON.stringify({ type: "user", text: `Header X-Sig=${customToken}` }) + "\n",
      "utf8"
    );

    try {
      // Without loadEnv, custom token is not matched by builtin patterns
      const noEnv = scrubLogs(logFile);
      expect(noEnv.totalRedactions).toBe(0);

      // With loadEnv + privacySafe
      const withEnv = scrubLogs(logFile, {
        loadEnv: true,
        envDir: tmpDir,
        privacySafe: true
      });
      expect(withEnv.armedEnvSecrets).toBe(1);
      expect(withEnv.totalRedactions).toBe(1);
      expect(withEnv.files[0]?.filePath).toBe("Session #1");
      expect(withEnv.categorySummaries[0]?.sampleMasked).toBe("[omitted in privacy mode]");

      // Reject combining --write and --output-dir
      expect(() =>
        scrubLogs(tmpDir, { write: true, outputDir: path.join(tmpDir, "out") })
      ).toThrow(/Cannot combine/);

      // Reject overlapping outputDir === sourceDir
      expect(() => scrubLogs(tmpDir, { outputDir: tmpDir })).toThrow(
        /cannot be the same/i
      );

      // Reject nonexistent path
      expect(() => scrubLogs("missing_scrub_path_xyz_999")).toThrow(/not found/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("CLI node dist/cli.js scrub runs dry run and copy mode with --json", () => {
    const cliPath = path.resolve(import.meta.dir, "..", "dist", "cli.js");
    expect(fs.existsSync(cliPath)).toBe(true);

    const { rootDir, dirtyFile, secrets } = createFixtureDir();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-cli-scrub-"));
    try {
      const dryRes = spawnSync(process.execPath, [cliPath, "scrub", dirtyFile], {
        encoding: "utf8"
      });
      expect(dryRes.status).toBe(0);
      expect(dryRes.stdout).toContain("DRY RUN PREVIEW");
      expect(dryRes.stdout).not.toContain(secrets.stripe);

      const copyRes = spawnSync(
        process.execPath,
        [cliPath, "scrub", rootDir, "--output-dir", outDir, "--json"],
        { encoding: "utf8" }
      );
      expect(copyRes.status).toBe(0);
      const parsed = JSON.parse(copyRes.stdout);
      expect(parsed.mode).toBe("copy");
      expect(parsed.totalRedactions).toBe(5);
      expect(parsed.filesWritten).toBe(2);
      expect(parsed.scrubberVersion).toBe(AGENTSHUNT_VERSION);
      expect(parsed.rulesDigest).toMatch(/^[a-f0-9]{12}$/);
      expect(fs.existsSync(path.join(outDir, "scrub-manifest.json"))).toBe(true);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, "scrub-manifest.json"), "utf8")
      );
      expect(manifest.scrubberVersion).toBe(AGENTSHUNT_VERSION);
      expect(manifest.rulesDigest).toMatch(/^[a-f0-9]{12}$/);
      expect(manifest.files.every((f: { scrubberVersion: string; rulesDigest: string }) =>
        f.scrubberVersion === AGENTSHUNT_VERSION && f.rulesDigest === manifest.rulesDigest
      )).toBe(true);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("deduplicates distinct credentials and classifies expired vs unexpired JWTs offline", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentshunt-jwt-triage-"));
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const expiredPayload = Buffer.from(
      JSON.stringify({ sub: "user_expired_123456", exp: 1_700_000_000 })
    ).toString("base64url");
    const futurePayload = Buffer.from(
      JSON.stringify({ sub: "user_active_987654", exp: 1_900_000_000 })
    ).toString("base64url");
    const sig = "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const expiredJwt = `${header}.${expiredPayload}.${sig}`;
    const unexpiredJwt = `${header}.${futurePayload}.${sig}`;
    const repeatedDbUrl = ["postgres://svc:RepeatSecret99", "db.internal:5432/app"].join("@");
    const fixedNowMs = 1_800_000_000 * 1000;

    try {
      const expiredOnlyFile = path.join(tmpDir, "expired-only.jsonl");
      fs.writeFileSync(
        expiredOnlyFile,
        [
          JSON.stringify({ type: "tool_result", text: `token=${expiredJwt}` }),
          JSON.stringify({ type: "tool_result", text: `token again=${expiredJwt}` })
        ].join("\n") + "\n",
        "utf8"
      );

      const expiredReport = scrubLogs(expiredOnlyFile, { nowMs: fixedNowMs });
      expect(expiredReport.totalRedactions).toBe(2);
      expect(expiredReport.totalDistinctSecrets).toBe(1);
      const jwtCat = expiredReport.categorySummaries.find((c) => c.category === "JWT");
      expect(jwtCat?.occurrences).toBe(2);
      expect(jwtCat?.distinctSecrets).toBe(1);
      expect(jwtCat?.rotationPriority).toBe("low");
      expect(jwtCat?.jwtBreakdown).toEqual({ expired: 1, unexpired: 0, noExp: 0 });
      expect(formatScrubReportTerminal(expiredReport)).toContain("[ROTATE LOW]");

      const mixedFile = path.join(tmpDir, "mixed.jsonl");
      fs.writeFileSync(
        mixedFile,
        [
          JSON.stringify({ type: "tool_result", text: `db=${repeatedDbUrl} ${repeatedDbUrl}` }),
          JSON.stringify({ type: "tool_result", text: `db=${repeatedDbUrl} jwt=${unexpiredJwt}` })
        ].join("\n") + "\n",
        "utf8"
      );

      const dirReport = scrubLogs(tmpDir, { nowMs: fixedNowMs });
      expect(dirReport.totalRedactions).toBe(6);
      expect(dirReport.totalDistinctSecrets).toBe(3);

      const dbCat = dirReport.categorySummaries.find((c) => c.category === "DBURL");
      expect(dbCat?.occurrences).toBe(3);
      expect(dbCat?.distinctSecrets).toBe(1);
      expect(dbCat?.rotationPriority).toBe("high");

      const mixedJwtCat = dirReport.categorySummaries.find((c) => c.category === "JWT");
      expect(mixedJwtCat?.occurrences).toBe(3);
      expect(mixedJwtCat?.distinctSecrets).toBe(2);
      expect(mixedJwtCat?.rotationPriority).toBe("high");
      expect(mixedJwtCat?.jwtBreakdown).toEqual({ expired: 1, unexpired: 1, noExp: 0 });

      const terminal = formatScrubReportTerminal(dirReport);
      expect(terminal).toContain("3 distinct credential(s)");
      expect(terminal).toContain(`Rules Provenance:      v${AGENTSHUNT_VERSION}`);
      expect(terminal).toContain("[ROTATE HIGH]");
      expect(terminal).toContain("https://github.com/Smartkamel/agentshunt");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
