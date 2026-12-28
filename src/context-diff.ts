import { estimateCacheBreakPenaltyUsd } from "./pricing.js";
import type {
  CacheBreakDiagnosis,
  ContextBreakdown,
  ContextBucket,
  ContextDiffItem,
  ContextDiffReport,
  ContextSegment,
  DiffLine,
  TokenUsage,
  ToolSchemaDrift
} from "./types.js";

export function buildContextBreakdown(segments: ContextSegment[]): ContextBreakdown {
  const buckets: Record<ContextBucket, number> = {
    system: 0,
    tools: 0,
    history: 0,
    tool_results: 0,
    user: 0
  };
  let totalTokens = 0;
  for (const seg of segments) {
    buckets[seg.bucket] += seg.tokens;
    totalTokens += seg.tokens;
  }
  return { totalTokens, buckets, segments };
}

/**
 * Computes a clean, bounded line diff between two strings, focusing on changed hunks.
 */
export function computeLineDiff(before: string, after: string, maxLines = 80): DiffLine[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);

  // Trim shared prefix and suffix for O(N) fast path on single-line mutations
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const lines: DiffLine[] = [];

  // Context before change (up to 2 lines)
  const ctxBeforeStart = Math.max(0, start - 2);
  for (let i = ctxBeforeStart; i < start; i += 1) {
    lines.push({ type: "context", text: a[i] ?? "" });
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  if (midA.length <= 120 && midB.length <= 120) {
    // Classic LCS on the changed middle region
    const m = midA.length;
    const n = midB.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () =>
      new Array<number>(n + 1).fill(0)
    );
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i]![j] = (dp[i + 1]?.[j + 1] ?? 0) + 1;
        } else {
          dp[i]![j] = Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && midA[i] === midB[j]) {
        lines.push({ type: "context", text: midA[i] ?? "" });
        i += 1;
        j += 1;
      } else if (
        j < n &&
        (i >= m || (dp[i]?.[j + 1] ?? 0) >= (dp[i + 1]?.[j] ?? 0))
      ) {
        lines.push({ type: "add", text: midB[j] ?? "" });
        j += 1;
      } else if (i < m) {
        lines.push({ type: "remove", text: midA[i] ?? "" });
        i += 1;
      }
      if (lines.length >= maxLines - 2) break;
    }
  } else {
    for (const line of midA.slice(0, Math.floor(maxLines / 2) - 2)) {
      lines.push({ type: "remove", text: line });
    }
    for (const line of midB.slice(0, Math.floor(maxLines / 2) - 2)) {
      lines.push({ type: "add", text: line });
    }
  }

  // Context after change (up to 2 lines)
  const ctxAfterEnd = Math.min(a.length, endA + 3);
  for (let i = endA + 1; i < ctxAfterEnd && lines.length < maxLines; i += 1) {
    lines.push({ type: "context", text: a[i] ?? "" });
  }

  return lines;
}

export function computeContextDiff(
  previousTurn: { id: string; segments: ContextSegment[] } | null,
  currentSegments: ContextSegment[],
  model: string
): ContextDiffReport {
  const breakdown = buildContextBreakdown(currentSegments);

  if (!previousTurn) {
    const items: ContextDiffItem[] = currentSegments.map((seg) => ({
      bucket: seg.bucket,
      label: seg.label,
      change: "added",
      deltaTokens: seg.tokens,
      beforeTokens: 0,
      afterTokens: seg.tokens,
      preview: seg.preview
    }));

    const largest = [...items].sort((a, b) => b.deltaTokens - a.deltaTokens)[0];

    return {
      previousTurnId: null,
      deltaTokens: breakdown.totalTokens,
      breakdown,
      items,
      largestGrowth: largest
        ? {
            label: largest.label,
            bucket: largest.bucket,
            deltaTokens: largest.deltaTokens
          }
        : undefined,
      cacheDiagnosis: {
        status: "first_turn",
        cacheHitRatio: 0,
        matchedPrefixTokens: 0,
        invalidatedTokens: 0,
        estimatedPenaltyUsd: 0,
        reason: "Initial turn establishes the prompt cache prefix."
      }
    };
  }

  const prevBreakdown = buildContextBreakdown(previousTurn.segments);
  const prevById = new Map<string, ContextSegment>();
  for (const seg of previousTurn.segments) {
    prevById.set(seg.id, seg);
  }
  const currById = new Map<string, ContextSegment>();
  for (const seg of currentSegments) {
    currById.set(seg.id, seg);
  }

  const items: ContextDiffItem[] = [];

  for (const seg of currentSegments) {
    const prev = prevById.get(seg.id);
    if (!prev) {
      items.push({
        bucket: seg.bucket,
        label: seg.label,
        change: "added",
        deltaTokens: seg.tokens,
        beforeTokens: 0,
        afterTokens: seg.tokens,
        preview: seg.preview,
        lines: seg.fullText
          .split(/\r?\n/)
          .slice(0, 24)
          .map((text) => ({ type: "add", text }))
      });
    } else if (prev.hash !== seg.hash) {
      items.push({
        bucket: seg.bucket,
        label: seg.label,
        change: "modified",
        deltaTokens: seg.tokens - prev.tokens,
        beforeTokens: prev.tokens,
        afterTokens: seg.tokens,
        preview: seg.preview,
        lines: computeLineDiff(prev.fullText, seg.fullText, 60)
      });
    }
  }

  for (const prev of previousTurn.segments) {
    if (!currById.has(prev.id)) {
      items.push({
        bucket: prev.bucket,
        label: prev.label,
        change: "removed",
        deltaTokens: -prev.tokens,
        beforeTokens: prev.tokens,
        afterTokens: 0,
        preview: prev.preview
      });
    }
  }

  const largest = [...items]
    .filter((i) => i.deltaTokens > 0)
    .sort((a, b) => b.deltaTokens - a.deltaTokens)[0];

  const cacheDiagnosis = analyzePrefixContinuity(
    previousTurn.segments,
    currentSegments,
    model
  );

  return {
    previousTurnId: previousTurn.id,
    deltaTokens: breakdown.totalTokens - prevBreakdown.totalTokens,
    breakdown,
    items,
    largestGrowth: largest
      ? {
          label: largest.label,
          bucket: largest.bucket,
          deltaTokens: largest.deltaTokens
        }
      : undefined,
    cacheDiagnosis
  };
}

function extractToolEntries(rawJson: string): Array<{ name: string; canonical: string }> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  const entries: Array<{ name: string; canonical: string }> = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;

    // Gemini format: { functionDeclarations: [{ name, ... }] }
    const decls = rec["functionDeclarations"] ?? rec["function_declarations"];
    if (Array.isArray(decls)) {
      for (const d of decls) {
        if (d && typeof d === "object" && !Array.isArray(d)) {
          const dRec = d as Record<string, unknown>;
          const name = typeof dRec["name"] === "string" ? dRec["name"] : `fn_${entries.length}`;
          entries.push({ name, canonical: JSON.stringify(dRec) });
        }
      }
      continue;
    }

    // OpenAI Chat format: { type: "function", function: { name, ... } }
    const fn = rec["function"];
    if (fn && typeof fn === "object" && !Array.isArray(fn)) {
      const fnRec = fn as Record<string, unknown>;
      const name = typeof fnRec["name"] === "string" ? fnRec["name"] : `tool_${i}`;
      entries.push({ name, canonical: JSON.stringify(rec) });
      continue;
    }

    // Anthropic & OpenAI Responses format: { name, description, input_schema / parameters }
    const name = typeof rec["name"] === "string" ? rec["name"] : `tool_${i}`;
    entries.push({ name, canonical: JSON.stringify(rec) });
  }

  return entries;
}

/**
 * Inspects two serialized tool definition lists (Anthropic, OpenAI, Gemini, or MCP)
 * to distinguish pure tool reordering from added, removed, or modified tool schemas.
 */
export function detectToolSchemaDrift(
  prevToolsJson: string,
  currToolsJson: string
): ToolSchemaDrift | undefined {
  const prevEntries = extractToolEntries(prevToolsJson);
  const currEntries = extractToolEntries(currToolsJson);
  if (!prevEntries || !currEntries) return undefined;

  const prevMap = new Map<string, string>();
  const currMap = new Map<string, string>();
  for (const e of prevEntries) prevMap.set(e.name, e.canonical);
  for (const e of currEntries) currMap.set(e.name, e.canonical);

  const addedTools: string[] = [];
  const removedTools: string[] = [];
  const modifiedTools: string[] = [];

  for (const e of currEntries) {
    if (!prevMap.has(e.name)) {
      addedTools.push(e.name);
    } else if (prevMap.get(e.name) !== e.canonical) {
      modifiedTools.push(e.name);
    }
  }
  for (const e of prevEntries) {
    if (!currMap.has(e.name)) {
      removedTools.push(e.name);
    }
  }

  const commonPrev = prevEntries.filter((e) => currMap.has(e.name)).map((e) => e.name);
  const commonCurr = currEntries.filter((e) => prevMap.has(e.name)).map((e) => e.name);
  const reordered =
    commonPrev.length >= 2 &&
    commonPrev.some((name, idx) => commonCurr[idx] !== name);

  if (
    !reordered &&
    addedTools.length === 0 &&
    removedTools.length === 0 &&
    modifiedTools.length === 0
  ) {
    return undefined;
  }

  const reorderedPreview = reordered
    ? `[${commonPrev.slice(0, 4).join(", ")}] -> [${commonCurr.slice(0, 4).join(", ")}]`
    : undefined;

  return {
    reordered,
    addedTools,
    removedTools,
    modifiedTools,
    reorderedPreview
  };
}

/**
 * Compares prompt prefix segments in exact wire order between Turn N-1 and Turn N
 * to pinpoint the exact segment and line that broke prompt caching.
 */
function analyzePrefixContinuity(
  prevSegments: ContextSegment[],
  currSegments: ContextSegment[],
  model: string
): CacheBreakDiagnosis {
  if (prevSegments.length === 0) {
    return {
      status: "first_turn",
      cacheHitRatio: 0,
      matchedPrefixTokens: 0,
      invalidatedTokens: 0,
      estimatedPenaltyUsd: 0
    };
  }

  let matchedPrefixTokens = 0;
  let breakIndex = -1;
  const minLen = Math.min(prevSegments.length, currSegments.length);

  for (let i = 0; i < minLen; i += 1) {
    const p = prevSegments[i]!;
    const c = currSegments[i]!;
    if (p.fullText === c.fullText) {
      matchedPrefixTokens += p.tokens;
    } else {
      breakIndex = i;
      break;
    }
  }

  // Case 1: All previous segments matched verbatim (pure append, ideal for prompt caching)
  if (breakIndex === -1 && currSegments.length >= prevSegments.length) {
    const currTotal = currSegments.reduce((sum, s) => sum + s.tokens, 0);
    const ratio = currTotal > 0 ? Math.min(1, matchedPrefixTokens / currTotal) : 0;
    return {
      status: "cache_hit",
      cacheHitRatio: Math.round(ratio * 1000) / 1000,
      matchedPrefixTokens,
      invalidatedTokens: 0,
      estimatedPenaltyUsd: 0,
      reason: `Prefix intact across ${prevSegments.length} segments (${matchedPrefixTokens.toLocaleString()} tokens eligible for cache reuse).`
    };
  }

  // Case 2: History was truncated or a segment inside the prefix mutated
  const idx = breakIndex === -1 ? currSegments.length : breakIndex;
  const invalidatedTokens = prevSegments
    .slice(idx)
    .reduce((sum, s) => sum + s.tokens, 0);
  const estimatedPenaltyUsd = estimateCacheBreakPenaltyUsd(model, invalidatedTokens);

  const prevSeg = prevSegments[idx];
  const currSeg = currSegments[idx];

  let breakLocation = prevSeg?.label ?? `segment[${idx}]`;
  let reason = `Prefix diverged at ${breakLocation}, invalidating ~${invalidatedTokens.toLocaleString()} previously cached tokens.`;
  let diffLines: DiffLine[] | undefined;
  let toolDrift: ToolSchemaDrift | undefined;

  if (prevSeg && currSeg) {
    diffLines = computeLineDiff(prevSeg.fullText, currSeg.fullText, 24);
    if (prevSeg.bucket === "system") {
      reason = `System prompt (${prevSeg.label}) mutated between turns, busting the entire downstream cache (~${invalidatedTokens.toLocaleString()} tokens).`;
    } else if (prevSeg.bucket === "tools") {
      toolDrift = detectToolSchemaDrift(prevSeg.fullText, currSeg.fullText);
      if (
        toolDrift &&
        toolDrift.reordered &&
        toolDrift.addedTools.length === 0 &&
        toolDrift.removedTools.length === 0 &&
        toolDrift.modifiedTools.length === 0
      ) {
        reason = `MCP / tool schemas were reordered (${toolDrift.reorderedPreview}), invalidating ~${invalidatedTokens.toLocaleString()} cached tokens. Sort tool definitions by name to keep prompt caching stable.`;
      } else if (toolDrift) {
        const parts: string[] = [];
        if (toolDrift.addedTools.length > 0) parts.push(`added: ${toolDrift.addedTools.join(", ")}`);
        if (toolDrift.removedTools.length > 0) parts.push(`removed: ${toolDrift.removedTools.join(", ")}`);
        if (toolDrift.modifiedTools.length > 0) parts.push(`modified: ${toolDrift.modifiedTools.join(", ")}`);
        if (toolDrift.reordered) parts.push("reordered");
        reason = `MCP / tool schema drift in ${prevSeg.label} (${parts.join("; ")}), invalidating ~${invalidatedTokens.toLocaleString()} cached tokens.`;
      } else {
        reason = `Tool definitions changed or reordered in ${prevSeg.label}, invalidating ~${invalidatedTokens.toLocaleString()} cached tokens.`;
      }
    } else {
      reason = `Earlier message (${prevSeg.label}) was edited or rewritten, invalidating ~${invalidatedTokens.toLocaleString()} cached tokens.`;
    }
  } else if (prevSeg && !currSeg) {
    breakLocation = prevSeg.label;
    reason = `Conversation history was truncated starting at ${prevSeg.label}, dropping ~${invalidatedTokens.toLocaleString()} cached tokens.`;
  }

  const prevTotal = prevSegments.reduce((sum, s) => sum + s.tokens, 0);
  const ratio = prevTotal > 0 ? matchedPrefixTokens / prevTotal : 0;

  return {
    status: invalidatedTokens >= 200 ? "cache_broken" : "cache_miss",
    cacheHitRatio: Math.round(ratio * 1000) / 1000,
    matchedPrefixTokens,
    invalidatedTokens,
    estimatedPenaltyUsd,
    breakLocation,
    reason,
    diffLines,
    toolDrift
  };
}

/**
 * Reconciles static prefix analysis with real provider usage once the response finishes.
 */
export function reconcileCacheDiagnosisWithUsage(
  diagnosis: CacheBreakDiagnosis,
  usage: TokenUsage,
  model: string
): CacheBreakDiagnosis {
  const totalPromptTokens =
    usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  if (totalPromptTokens <= 0) {
    return diagnosis;
  }

  const realHitRatio =
    Math.round((usage.cacheReadTokens / totalPromptTokens) * 1000) / 1000;

  // If static prefix analysis detected a prefix break, keep the exact root-cause diff & update numbers
  if (diagnosis.status === "cache_broken") {
    const invalidated =
      usage.cacheReadTokens === 0 && diagnosis.invalidatedTokens > 0
        ? Math.max(diagnosis.invalidatedTokens, Math.min(usage.inputTokens, diagnosis.invalidatedTokens))
        : diagnosis.invalidatedTokens;
    return {
      ...diagnosis,
      cacheHitRatio: realHitRatio,
      invalidatedTokens: invalidated,
      estimatedPenaltyUsd: estimateCacheBreakPenaltyUsd(model, invalidated)
    };
  }

  if (diagnosis.status === "first_turn") {
    return {
      ...diagnosis,
      cacheHitRatio: realHitRatio
    };
  }

  if (usage.cacheReadTokens > 0) {
    return {
      ...diagnosis,
      status: "cache_hit",
      cacheHitRatio: realHitRatio,
      reason: `Cache hit: ${usage.cacheReadTokens.toLocaleString()} cached tokens reused (${Math.round(realHitRatio * 100)}% of prompt).`
    };
  }

  if (!usage.estimated && usage.cacheReadTokens === 0 && totalPromptTokens >= 1024) {
    return {
      ...diagnosis,
      status: "cache_miss",
      cacheHitRatio: 0,
      reason:
        diagnosis.reason ??
        "Provider reported 0 cache read tokens (cache TTL may have expired or cache breakpoints are missing)."
    };
  }

  return {
    ...diagnosis,
    cacheHitRatio: realHitRatio
  };
}
