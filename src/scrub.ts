import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  collectJsonlFiles,
  discoverDefaultLogFiles
} from "./audit.js";
import type { RedactionEvent } from "./types.js";
import {
  computeBuiltinPatternsDigest,
  computeCategoryRotationTriage,
  SecretVault,
  type JwtExpiryBreakdown,
  type RotationPriority
} from "./vault.js";
import { AGENTSHUNT_VERSION } from "./version.js";

const PRECISE_PATTERN_PRECHECK =
  /PRIVATE KEY-----|\bsk-ant-[a-zA-Z0-9_-]{20,}|\bsk-(?:proj-|svcacct-|admin-)?[a-zA-Z0-9_-]{24,}|\b(?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{16,}|\bAKIA[0-9A-Z]{16}\b|\b(?:ghp_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,}|gho_[a-zA-Z0-9]{30,})|\bxox[baprs]-[0-9A-Za-z-]{16,}|\bAIza[0-9A-Za-z_-]{30,}|\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\\?\/\\?\/|\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\./;

function lineMayContainPatternSecret(text: string): boolean {
  return PRECISE_PATTERN_PRECHECK.test(text);
}

export type ScrubMode = "dry-run" | "copy" | "in-place";

export interface ScrubCategoryCount {
  category: string;
  label: string;
  occurrences: number;
  distinctSecrets: number;
  filesAffected: number;
  rotationPriority: RotationPriority;
  jwtBreakdown?: JwtExpiryBreakdown;
  sampleMasked: string;
}

export interface ScrubFileResult {
  filePath: string;
  label: string;
  scrubberVersion: string;
  rulesDigest: string;
  outputPath: string | null;
  backupPath: string | null;
  totalLines: number;
  modifiedLines: number;
  redactedOccurrences: number;
  distinctSecrets: number;
  categories: Record<string, number>;
  sha256Before: string;
  sha256After: string;
  written: boolean;
}

export interface ScrubOptions {
  homeDir?: string;
  days?: number;
  write?: boolean;
  outputDir?: string;
  dirtyOnly?: boolean;
  backup?: boolean;
  loadEnv?: boolean;
  envDir?: string;
  manifestPath?: string;
  privacySafe?: boolean;
  nowMs?: number;
}

export interface ScrubReport {
  mode: ScrubMode;
  scrubberVersion: string;
  rulesDigest: string;
  generatedAt: string;
  scannedFiles: number;
  filesWithSecrets: number;
  filesWritten: number;
  totalLinesScanned: number;
  totalModifiedLines: number;
  totalRedactions: number;
  totalDistinctSecrets: number;
  armedEnvSecrets: number;
  outputDir: string | null;
  manifestPath: string | null;
  categorySummaries: ScrubCategoryCount[];
  files: ScrubFileResult[];
}

export interface ScrubContentResult {
  output: string;
  totalLines: number;
  modifiedLines: number;
  redactedOccurrences: number;
  categories: Record<string, number>;
  events: RedactionEvent[];
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function isHugeBase64Blob(text: string): boolean {
  if (text.length <= 200_000) return false;
  if (text.startsWith("data:image/") && text.includes(";base64,")) {
    return true;
  }
  return /^[A-Za-z0-9+/=\r\n]+$/.test(text);
}

function writeFileAtomic(destPath: string, content: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.agentshunt.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Best effort cleanup
    }
    throw err;
  }
}

function isPathInsideDir(targetFile: string, dirPath: string): boolean {
  const rel = path.relative(path.resolve(dirPath), path.resolve(targetFile));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function sameResolvedPath(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function redactParsedJsonNode(
  node: unknown,
  vault: SecretVault,
  options: { redactEnv: boolean; redactPatterns: boolean },
  lineRedactions: Map<string, RedactionEvent>
): unknown {
  if (typeof node === "string") {
    if (isHugeBase64Blob(node)) return node;
    const runPatterns =
      options.redactPatterns && lineMayContainPatternSecret(node);
    if (!options.redactEnv && !runPatterns) return node;
    return vault.redactString(
      node,
      { redactEnv: options.redactEnv, redactPatterns: runPatterns },
      lineRedactions
    );
  }
  if (Array.isArray(node)) {
    return node.map((item) =>
      redactParsedJsonNode(item, vault, options, lineRedactions)
    );
  }
  if (node !== null && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    const isBase64Source = obj["type"] === "base64";
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      if (
        isBase64Source &&
        key === "data" &&
        typeof val === "string" &&
        val.length > 50_000
      ) {
        result[key] = val;
      } else {
        result[key] = redactParsedJsonNode(val, vault, options, lineRedactions);
      }
    }
    return result;
  }
  return node;
}

/**
 * Scrubs secrets from JSONL content line by line while preserving exact line
 * endings and validating JSON syntax on every rewritten JSON line.
 */
export function scrubJsonlContent(
  content: string,
  vault: SecretVault,
  options?: { redactEnv?: boolean; redactPatterns?: boolean }
): ScrubContentResult {
  const redactEnv = options?.redactEnv ?? false;
  const redactPatterns = options?.redactPatterns ?? true;

  // Fast whole-file skip when no env secrets are armed and no pattern matches anywhere
  if (!redactEnv && (!redactPatterns || !lineMayContainPatternSecret(content))) {
    let totalLines = 0;
    let pos = 0;
    while (pos < content.length) {
      const nl = content.indexOf("\n", pos);
      const end = nl === -1 ? content.length : nl;
      let hasNonWs = false;
      for (let i = pos; i < end; i += 1) {
        const ch = content.charCodeAt(i);
        if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0d) {
          hasNonWs = true;
          break;
        }
      }
      if (hasNonWs) totalLines += 1;
      pos = nl === -1 ? content.length : nl + 1;
    }
    return {
      output: content,
      totalLines,
      modifiedLines: 0,
      redactedOccurrences: 0,
      categories: {},
      events: []
    };
  }

  const chunks: string[] = [];
  let totalLines = 0;
  let modifiedLines = 0;
  let redactedOccurrences = 0;
  const categories: Record<string, number> = {};
  const fileEvents = new Map<string, RedactionEvent>();

  const recordLineEvents = (lineEvents: Map<string, RedactionEvent>): void => {
    for (const ev of lineEvents.values()) {
      redactedOccurrences += ev.outboundCount;
      categories[ev.category] = (categories[ev.category] ?? 0) + ev.outboundCount;
      const existing = fileEvents.get(ev.placeholder);
      if (existing) {
        existing.outboundCount += ev.outboundCount;
      } else {
        fileEvents.set(ev.placeholder, { ...ev });
      }
    }
  };

  let pos = 0;
  while (pos < content.length) {
    const nl = content.indexOf("\n", pos);
    let rawLineWithSep: string;
    if (nl === -1) {
      rawLineWithSep = content.slice(pos);
      pos = content.length;
    } else {
      rawLineWithSep = content.slice(pos, nl + 1);
      pos = nl + 1;
    }

    const sep = rawLineWithSep.endsWith("\r\n")
      ? "\r\n"
      : rawLineWithSep.endsWith("\n")
        ? "\n"
        : "";
    const lineBody =
      sep.length > 0
        ? rawLineWithSep.slice(0, rawLineWithSep.length - sep.length)
        : rawLineWithSep;

    if (lineBody.trim().length === 0) {
      chunks.push(rawLineWithSep);
      continue;
    }

    totalLines += 1;

    if (!redactEnv && (!redactPatterns || !lineMayContainPatternSecret(lineBody))) {
      chunks.push(rawLineWithSep);
      continue;
    }

    let parsed: unknown;
    let isJsonLine = false;
    try {
      parsed = JSON.parse(lineBody);
      isJsonLine = true;
    } catch {
      isJsonLine = false;
    }

    const lineEvents = new Map<string, RedactionEvent>();
    if (isJsonLine) {
      const sanitized = redactParsedJsonNode(
        parsed,
        vault,
        { redactEnv, redactPatterns },
        lineEvents
      );
      if (lineEvents.size === 0) {
        chunks.push(rawLineWithSep);
        continue;
      }
      const serialized = JSON.stringify(sanitized);
      // Verify rewritten line remains valid JSON before accepting it
      JSON.parse(serialized);
      chunks.push(serialized + sep);
      modifiedLines += 1;
      recordLineEvents(lineEvents);
    } else {
      const runPatterns = redactPatterns && lineMayContainPatternSecret(lineBody);
      if (!redactEnv && !runPatterns) {
        chunks.push(rawLineWithSep);
        continue;
      }
      const redactedLine = vault.redactString(
        lineBody,
        { redactEnv, redactPatterns: runPatterns },
        lineEvents
      );
      if (lineEvents.size === 0 || redactedLine === lineBody) {
        chunks.push(rawLineWithSep);
        continue;
      }
      chunks.push(redactedLine + sep);
      modifiedLines += 1;
      recordLineEvents(lineEvents);
    }
  }

  return {
    output: modifiedLines === 0 ? content : chunks.join(""),
    totalLines,
    modifiedLines,
    redactedOccurrences,
    categories,
    events: Array.from(fileEvents.values())
  };
}

export function scrubLogs(
  targetPath?: string,
  options?: ScrubOptions
): ScrubReport {
  if (options?.write && options?.outputDir) {
    throw new Error(
      "Cannot combine --write and --output-dir. Use --output-dir for copy mode or --write for backed up in place scrubbing."
    );
  }

  const mode: ScrubMode = options?.outputDir
    ? "copy"
    : options?.write
      ? "in-place"
      : "dry-run";
  const homeDir = options?.homeDir ?? os.homedir();
  const days = options?.days ?? 0;
  const resolvedOutputDir = options?.outputDir
    ? path.resolve(options.outputDir)
    : null;

  let targetKind: "file" | "dir" | "default" = "default";
  let resolvedTargetDir: string | null = null;
  let files: string[] = [];

  if (targetPath) {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Scrub path not found: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      targetKind = "file";
      files = [resolved];
    } else {
      targetKind = "dir";
      resolvedTargetDir = resolved;
      if (resolvedOutputDir && sameResolvedPath(resolvedOutputDir, resolved)) {
        throw new Error(
          "Output directory cannot be the same as the source directory. Choose a separate directory for --output-dir."
        );
      }
      const cutoffMs =
        days > 0 ? Date.now() - days * 86_400_000 : null;
      collectJsonlFiles(resolved, 5, cutoffMs, files);
    }
  } else {
    files = discoverDefaultLogFiles({ homeDir, days });
  }

  // Exclude any files already inside outputDir so repeated runs never re-scan outputs
  if (resolvedOutputDir) {
    files = files.filter((file) => !isPathInsideDir(file, resolvedOutputDir));
  }

  const computeCopyDestination = (srcFile: string): string => {
    if (!resolvedOutputDir) {
      throw new Error("Internal error: outputDir not set.");
    }
    if (targetKind === "file") {
      return path.join(resolvedOutputDir, path.basename(srcFile));
    }
    if (targetKind === "dir" && resolvedTargetDir) {
      const rel = path.relative(resolvedTargetDir, srcFile);
      return path.join(resolvedOutputDir, rel);
    }
    const relFromHome = path.relative(homeDir, srcFile);
    if (relFromHome && !relFromHome.startsWith("..") && !path.isAbsolute(relFromHome)) {
      return path.join(resolvedOutputDir, relFromHome);
    }
    return path.join(resolvedOutputDir, path.basename(srcFile));
  };

  // Validate copy destinations before writing anything to disk
  const copyDestinations = new Map<string, string>();
  if (mode === "copy" && resolvedOutputDir) {
    for (const file of files) {
      const dest = computeCopyDestination(file);
      if (sameResolvedPath(dest, file)) {
        throw new Error(
          `Output path resolves to the same file as source transcript: ${file}. Choose a separate directory for --output-dir.`
        );
      }
      copyDestinations.set(file, dest);
    }
  }

  const vault = new SecretVault();
  const rulesDigest = computeBuiltinPatternsDigest();
  const nowMs = options?.nowMs ?? Date.now();
  let armedEnvSecrets = 0;
  if (options?.loadEnv) {
    armedEnvSecrets = vault.loadEnvFilesFromDir(options.envDir ?? process.cwd());
  }
  const redactEnv = Boolean(options?.loadEnv && armedEnvSecrets > 0);

  const fileResults: ScrubFileResult[] = [];
  const allPlaceholders = new Set<string>();
  const categoryMap = new Map<
    string,
    {
      category: string;
      label: string;
      occurrences: number;
      placeholdersSet: Set<string>;
      rawValuesSet: Set<string>;
      filesSet: Set<string>;
      sampleMasked: string;
    }
  >();

  let totalLinesScanned = 0;
  let totalModifiedLines = 0;
  let totalRedactions = 0;
  let filesWithSecrets = 0;
  let filesWritten = 0;

  for (const file of files) {
    let rawContent = "";
    try {
      rawContent = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }

    const sha256Before = sha256Hex(rawContent);
    const scrubbed = scrubJsonlContent(rawContent, vault, {
      redactEnv,
      redactPatterns: true
    });
    const sha256After =
      scrubbed.modifiedLines === 0 ? sha256Before : sha256Hex(scrubbed.output);

    const label = `${path.basename(path.dirname(file))}/${path.basename(file, ".jsonl")}`;
    let outputPath: string | null = null;
    let backupPath: string | null = null;
    let written = false;

    if (mode === "copy" && resolvedOutputDir) {
      const dest = copyDestinations.get(file)!;
      const shouldWrite = !options?.dirtyOnly || scrubbed.redactedOccurrences > 0;
      if (shouldWrite) {
        writeFileAtomic(dest, scrubbed.output);
        outputPath = dest;
        written = true;
        filesWritten += 1;
      }
    } else if (mode === "in-place" && scrubbed.redactedOccurrences > 0) {
      if (options?.backup !== false) {
        const bak = `${file}.agentshunt.bak`;
        if (!fs.existsSync(bak)) {
          fs.copyFileSync(file, bak);
        }
        backupPath = bak;
      }
      writeFileAtomic(file, scrubbed.output);
      outputPath = file;
      written = true;
      filesWritten += 1;
    }

    totalLinesScanned += scrubbed.totalLines;
    totalModifiedLines += scrubbed.modifiedLines;
    totalRedactions += scrubbed.redactedOccurrences;
    if (scrubbed.redactedOccurrences > 0) {
      filesWithSecrets += 1;
    }

    for (const ev of scrubbed.events) {
      allPlaceholders.add(ev.placeholder);
      const rawValue = vault.getRawValueForPlaceholder(ev.placeholder);
      const existing = categoryMap.get(ev.category);
      if (existing) {
        existing.occurrences += ev.outboundCount;
        existing.placeholdersSet.add(ev.placeholder);
        if (rawValue) existing.rawValuesSet.add(rawValue);
        existing.filesSet.add(file);
      } else {
        categoryMap.set(ev.category, {
          category: ev.category,
          label: ev.label,
          occurrences: ev.outboundCount,
          placeholdersSet: new Set([ev.placeholder]),
          rawValuesSet: new Set(rawValue ? [rawValue] : []),
          filesSet: new Set([file]),
          sampleMasked: ev.maskedPreview
        });
      }
    }

    fileResults.push({
      filePath: file,
      label,
      scrubberVersion: AGENTSHUNT_VERSION,
      rulesDigest,
      outputPath,
      backupPath,
      totalLines: scrubbed.totalLines,
      modifiedLines: scrubbed.modifiedLines,
      redactedOccurrences: scrubbed.redactedOccurrences,
      distinctSecrets: scrubbed.events.length,
      categories: scrubbed.categories,
      sha256Before,
      sha256After,
      written
    });
  }

  fileResults.sort((a, b) => b.redactedOccurrences - a.redactedOccurrences);

  const categorySummaries: ScrubCategoryCount[] = Array.from(categoryMap.values())
    .map((entry) => {
      const triage = computeCategoryRotationTriage(
        entry.category,
        entry.rawValuesSet,
        nowMs
      );
      return {
        category: entry.category,
        label: entry.label,
        occurrences: entry.occurrences,
        distinctSecrets: entry.placeholdersSet.size,
        filesAffected: entry.filesSet.size,
        rotationPriority: triage.rotationPriority,
        ...(triage.jwtBreakdown ? { jwtBreakdown: triage.jwtBreakdown } : {}),
        sampleMasked: options?.privacySafe
          ? "[omitted in privacy mode]"
          : entry.sampleMasked
      };
    })
    .sort((a, b) => b.occurrences - a.occurrences);

  const manifestTarget = options?.manifestPath
    ? path.resolve(options.manifestPath)
    : mode === "copy" && resolvedOutputDir
      ? path.join(resolvedOutputDir, "scrub-manifest.json")
      : null;

  const finalFiles = options?.privacySafe
    ? fileResults.map((f, idx) => ({
        ...f,
        filePath: `Session #${idx + 1}`,
        label: `Session #${idx + 1}`,
        outputPath: f.outputPath ? "[omitted in privacy mode]" : null,
        backupPath: f.backupPath ? "[omitted in privacy mode]" : null
      }))
    : fileResults;

  const report: ScrubReport = {
    mode,
    scrubberVersion: AGENTSHUNT_VERSION,
    rulesDigest,
    generatedAt: new Date().toISOString(),
    scannedFiles: fileResults.length,
    filesWithSecrets,
    filesWritten,
    totalLinesScanned,
    totalModifiedLines,
    totalRedactions,
    totalDistinctSecrets: allPlaceholders.size,
    armedEnvSecrets,
    outputDir:
      resolvedOutputDir && options?.privacySafe
        ? "[omitted in privacy mode]"
        : resolvedOutputDir,
    manifestPath:
      manifestTarget && options?.privacySafe
        ? "[omitted in privacy mode]"
        : manifestTarget,
    categorySummaries,
    files: finalFiles
  };

  if (manifestTarget) {
    writeFileAtomic(manifestTarget, JSON.stringify(report, null, 2) + "\n");
  }

  return report;
}

export function formatScrubReportTerminal(
  report: ScrubReport,
  options?: { targetHint?: string }
): string {
  const modeBanner =
    report.mode === "dry-run"
      ? "DRY RUN PREVIEW"
      : report.mode === "copy"
        ? "COPY MODE"
        : "IN PLACE WITH BACKUP";

  const lines: string[] = [
    "",
    `  AgentShunt Offline Transcript Scrubber (${modeBanner})`,
    `  Scanned ${report.scannedFiles} log files (${report.totalLinesScanned.toLocaleString()} lines)`,
    ""
  ];

  if (report.scannedFiles === 0) {
    lines.push(
      "  No Claude Code, Codex, or AgentShunt JSONL transcripts found.",
      "  Pass a custom log path: npx agentshunt scrub ./path/to/session.jsonl",
      ""
    );
    return lines.join("\n");
  }

  lines.push(
    `  Files With Secrets:    ${report.filesWithSecrets} of ${report.scannedFiles}`,
    `  Total Secret Hits:     ${report.totalRedactions} across ${report.totalModifiedLines} lines (${report.totalDistinctSecrets} distinct credential(s))`,
    `  Rules Provenance:      v${report.scrubberVersion} (digest ${report.rulesDigest})`
  );
  if (report.armedEnvSecrets > 0) {
    lines.push(`  Armed .env Secrets:    ${report.armedEnvSecrets}`);
  }
  if (report.mode !== "dry-run") {
    lines.push(`  Files Written:         ${report.filesWritten}`);
  }
  if (report.outputDir) {
    lines.push(`  Output Directory:      ${report.outputDir}`);
  }
  if (report.manifestPath) {
    lines.push(`  Verification Manifest: ${report.manifestPath}`);
  }
  lines.push("");

  if (report.totalRedactions === 0) {
    lines.push(
      "  All scanned transcripts are clean. No secret patterns matched.",
      "  GitHub & updates: https://github.com/Smartkamel/agentshunt",
      ""
    );
    return lines.join("\n");
  }

  lines.push("  Secret Categories Found:");
  for (const cat of report.categorySummaries) {
    const priorityTag = cat.rotationPriority === "high" ? "ROTATE HIGH" : "ROTATE LOW";
    let jwtDetail = "";
    if (cat.jwtBreakdown) {
      const { expired, unexpired, noExp } = cat.jwtBreakdown;
      const parts = [`${expired} expired`, `${unexpired} unexpired`];
      if (noExp > 0) parts.push(`${noExp} without exp`);
      jwtDetail = ` (JWT exp: ${parts.join(", ")})`;
    }
    lines.push(
      `    [SECRET] ${cat.label} (${cat.category}) [${priorityTag}]: ${cat.occurrences} hit(s), ${cat.distinctSecrets} distinct across ${cat.filesAffected} file(s)${jwtDetail} (sample: ${cat.sampleMasked})`
    );
  }
  lines.push("");

  const dirtyFiles = report.files.filter((f) => f.redactedOccurrences > 0);
  const tag =
    report.mode === "dry-run"
      ? "DRY RUN"
      : report.mode === "copy"
        ? "COPIED"
        : "SCRUBBED";

  lines.push(`  Per File Verification Log (${dirtyFiles.length} file(s) with hits):`);
  for (const f of dirtyFiles) {
    const breakdown = Object.entries(f.categories)
      .sort((a, b) => b[1] - a[1])
      .map(([cat, count]) => `${cat}: ${count}`)
      .join(", ");
    lines.push(
      `    [${tag}] ${f.label}: ${f.redactedOccurrences} hit(s), ${f.distinctSecrets} distinct on ${f.modifiedLines} line(s) (${breakdown})`
    );
    if (report.mode === "copy" && f.outputPath) {
      lines.push(`             output: ${f.outputPath}`);
    } else if (report.mode === "in-place" && f.backupPath) {
      lines.push(`             backup: ${f.backupPath}`);
    }
  }

  const cleanCount = report.scannedFiles - dirtyFiles.length;
  if (cleanCount > 0) {
    lines.push(`    [CLEAN]  ${cleanCount} other file(s) verified with 0 secrets`);
  }
  lines.push("");

  if (report.totalDistinctSecrets > 0) {
    lines.push(
      "  Note: Scrubbing cleans local transcripts, but any [ROTATE HIGH] credential that already synced to backups or exports should still be rotated."
    );
  }

  if (report.mode === "dry-run") {
    const hintArg = options?.targetHint ? ` ${options.targetHint}` : "";
    lines.push(
      "  Dry run complete. No files were modified on disk.",
      `  Write sanitized copies safely: npx agentshunt scrub${hintArg} --output-dir ./scrubbed-logs`,
      `  Or scrub in place with backups: npx agentshunt scrub${hintArg} --write`
    );
  }

  lines.push("  GitHub & updates: https://github.com/Smartkamel/agentshunt", "");

  return lines.join("\n");
}
