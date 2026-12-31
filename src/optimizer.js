export const DIRECTIVES = {
  off: "",
  caveman: [
    "[LLMDIET PROTOCOL]",
    "- Output terse English: drop articles (a/an/the), filler, pleasantries, and hedging.",
    "- Keep exact technical terms, code, JSON, file paths, and numbers untouched.",
    "- When calling tools, emit ONLY the tool call with zero prose."
  ].join("\n"),
  wenyan: [
    "[LLMDIET PROTOCOL]",
    "- 思考規範：內部推理（reasoning / think）須用極簡文言文以省 token（例：「查行首，缺引號，即改之」）；程式碼、變數名、路徑保原文。",
    "- Output terse English (Caveman Mode): drop articles (a/an/the), filler, pleasantries, hedging.",
    "- Keep exact technical terms, code, JSON, file paths, and numbers untouched.",
    "- When calling tools, emit ONLY the tool call with zero prose."
  ].join("\n")
};

export const REMINDERS = {
  off: "",
  caveman: "[llmdiet: reply terse Caveman English, no filler]",
  wenyan: "[llmdiet: 內部思考須用極簡文言文；對外答覆用極簡英文]"
};

export const DEFAULT_OPTIONS = {
  keepRecentTools: 4,
  pruneBatch: 4,
  maxToolChars: 3000,
  minPruneChars: 200,
  foldLogs: true,
  smartStubs: true,
  stubMaxChars: 360,
  pruneAboveTokens: 0,
  mode: "off",
  stripReasoning: true,
  stripImages: false,
  loopBreaker: true,
  loopSoft: 3,
  loopHard: 6,
  readThrashSoft: 4,
  readThrashHard: 8,
  pingPongSoft: 3,
  pingPongHard: 5
};

function computeStaleIndices(indices, keepRecent, batchSize) {
  if (!keepRecent || indices.length <= keepRecent) return new Set();
  const excess = indices.length - keepRecent;
  const b = Math.max(1, batchSize || 1);
  const pruneCount = Math.floor(excess / b) * b;
  return pruneCount > 0 ? new Set(indices.slice(0, pruneCount)) : new Set();
}

const ERROR_RE =
  /\b([a-z]*error|exception|traceback|failed|failure|fatal|panic|enoent|econnrefused|timeout|timed out|cannot query field|unknown type|invalid value|rejected)\b|"errors"\s*:\s*\[|exit code\s+[1-9]/i;

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function lineTemplate(line) {
  return line
    .trim()
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>")
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<t>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/0x[0-9a-f]+/gi, "<hex>")
    .replace(/\b[0-9a-f]{10,}\b/gi, "<id>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ");
}

/**
 * In-place deterministic folding of noisy tool outputs on arrival:
 * 1. Strips ANSI escape sequences & collapses \r progress-bar overwrites.
 * 2. Folds runs of >=3 consecutive lines sharing the same structural template
 *    (keeping first + last verbatim, e.g. repetitive INFO/access/download/test logs).
 * 3. Collapses >=3 consecutive blank lines to 1.
 * Leaves unique code/error/config lines intact and preserves KV cache stability.
 */
export function foldToolOutput(text, minFoldChars = 300) {
  if (typeof text !== "string" || text.length < minFoldChars) {
    return { text, savedChars: 0, folded: false };
  }
  if (text.startsWith("[llmdiet pruned older tool output:")) {
    return { text, savedChars: 0, folded: false };
  }

  let cleaned = text.replace(ANSI_RE, "");
  // Collapse carriage-return progress overwrites within each line
  if (cleaned.includes("\r")) {
    cleaned = cleaned
      .split("\n")
      .map((rawLine) => {
        const stripped = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        const lastCr = stripped.lastIndexOf("\r");
        return lastCr >= 0 ? stripped.slice(lastCr + 1) : stripped;
      })
      .join("\n");
  }

  const lines = cleaned.split("\n");
  if (lines.length < 4) {
    const saved = text.length - cleaned.length;
    return saved > 0
      ? { text: cleaned, savedChars: saved, folded: true }
      : { text, savedChars: 0, folded: false };
  }

  const out = [];
  let i = 0;
  let didFold = cleaned.length < text.length;

  while (i < lines.length) {
    // Collapse >=3 consecutive blank lines to 1
    if (!lines[i].trim()) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j - i >= 3) {
        out.push("");
        didFold = true;
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
      continue;
    }

    const tmpl = lineTemplate(lines[i]);
    let j = i + 1;
    while (j < lines.length && lines[j].trim() && lineTemplate(lines[j]) === tmpl) {
      j++;
    }
    const runLen = j - i;
    if (runLen >= 3) {
      out.push(lines[i]);
      out.push(`  [llmdiet folded ${runLen - 2} similar lines]`);
      out.push(lines[j - 1]);
      didFold = true;
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }

  if (!didFold) return { text, savedChars: 0, folded: false };
  const result = out.join("\n");
  const saved = text.length - result.length;
  if (saved <= 0) return { text, savedChars: 0, folded: false };
  return { text: result, savedChars: saved, folded: true };
}

function truncateText(text, maxChars) {
  if (!maxChars || text.length <= maxChars) return { text, savedChars: 0, truncated: false };
  const half = Math.floor(maxChars / 2);
  const dropped = text.length - maxChars;
  const out = `${text.slice(0, half)}\n...[llmdiet truncated ${dropped} chars]...\n${text.slice(-half)}`;
  return { text: out, savedChars: Math.max(0, text.length - out.length), truncated: true };
}

const FACT_CRITICAL_RE =
  /\b(error|fatal|panic|critical|exception|traceback|failed|fail\b|err_[a-z0-9_]+|econnrefused|enoent|eaddrinuse|etimedout|timeout|timed out|bug:|fixme:|todo:)\b|exit code\s+[1-9]|\b(500|502|503|504|401|403|404)\b/i;
const FACT_CONFIG_RE =
  /\b(warn|warning|export\s+(?:default\s+)?(?:const|let|var|async\s+function|function|class)|def\s+\w+|class\s+\w+|func\s+\w+|new\s+Pool|createPool|listen\s*\(|on branch\s+\S+|modified:|deleted:|untracked)\b|\b(port|host|max|timeout|endpoint|database|version|scripts|dependencies)\s*[:=]/i;
const FACT_REF_RE =
  /[\w.-]+\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|c|cpp|h|java|cs|ps1|sh|json|ya?ml|toml|sql|env|log):\d+|\b\d{1,3}(?:\.\d{1,3}){3}:\d+\b|localhost:\d+|\bPID=\d+\b/i;
const FACT_HEADER_RE = /^(?:={2,}|\/\/|#|---|\+\+\+|diff --git\b)/;
const FACT_NOISE_INFO_RE = /\bINFO\b.*\b200\b.*\b\d+ms\b/;
const FACT_JSON_SUMMARY_RE = /^\s*\{.*["']\w+["']\s*:.+\}\s*$/;

/**
 * Deterministically extracts compact high-signal lines (headers, errors, ports,
 * config keys, exports, file:line refs) from a tool output before pruning.
 * Pure regex/heuristics: zero dependencies, zero LLM calls, KV-cache stable.
 */
export function extractKeyFacts(text, maxChars = 360) {
  if (typeof text !== "string" || !text || maxChars <= 0) return "";
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length === 0) return "";

  const candidates = [];
  const seenKeys = new Set();

  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx].trim();
    if (!line || line.length < 4) continue;
    if (/^[-=_*#`~{}\[\],.;:]+$/.test(line)) continue;

    let score = 0;
    const isHeader =
      idx === 0 &&
      line.length <= 100 &&
      (FACT_HEADER_RE.test(line) || /[\\/][\w.-]+\.\w+/.test(line));
    if (isHeader) score += 6;

    const hasCrit = FACT_CRITICAL_RE.test(line);
    const hasCfg = FACT_CONFIG_RE.test(line);
    const hasRef = FACT_REF_RE.test(line);
    const hasJson = FACT_JSON_SUMMARY_RE.test(line) && line.length <= 220;

    if (hasCrit) score += 5;
    if (hasCfg) score += 4;
    if (hasRef) score += 3;
    if (hasJson) score += 3;

    if (!hasCrit && FACT_NOISE_INFO_RE.test(line)) score -= 5;

    if (score < 3) continue;

    // Deduplicate near-identical repeated lines (normalize numbers/hex)
    const dedupeKey = line
      .toLowerCase()
      .replace(/[0-9a-f]{8,}/g, "#")
      .replace(/\d+/g, "#")
      .replace(/\s+/g, " ")
      .slice(0, 80);
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    candidates.push({ idx, score, isHeader, line });
  }

  if (candidates.length === 0) return "";

  // Sort by priority (header first, then highest score, then later lines win ties for logs/tails)
  candidates.sort((a, b) => {
    if (a.isHeader !== b.isHeader) return a.isHeader ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.idx - b.idx;
  });

  const picked = [];
  let used = 0;
  for (const c of candidates) {
    const clip = c.line.length > 160 ? `${c.line.slice(0, 157)}...` : c.line;
    const cost = clip.length + (picked.length > 0 ? 1 : 0);
    if (used + cost > maxChars) {
      if (picked.length === 0 && maxChars >= 40) {
        picked.push({ idx: c.idx, text: `${clip.slice(0, maxChars - 3)}...` });
      }
      continue;
    }
    picked.push({ idx: c.idx, text: clip });
    used += cost;
    if (used >= maxChars - 16) break;
  }

  picked.sort((a, b) => a.idx - b.idx);
  return picked.map((p) => p.text).join("\n");
}

export function estimatePayloadTokens(data) {
  if (!data || typeof data !== "object") return 0;
  let chars = 0;
  const addContent = (c) => {
    if (typeof c === "string") chars += c.length;
    else if (Array.isArray(c)) {
      for (const p of c) {
        if (typeof p === "string") chars += p.length;
        else if (p && typeof p.text === "string") chars += p.text.length;
        else if (p && p.type === "tool_result") addContent(p.content);
        else if (p && p.type === "tool_use" && p.input) chars += JSON.stringify(p.input).length;
        else if (p && p.functionResponse?.response) chars += JSON.stringify(p.functionResponse.response).length;
        else if (p && p.functionCall?.args) chars += JSON.stringify(p.functionCall.args).length;
        else if (p) chars += 120;
      }
    }
  };
  if (typeof data.instructions === "string") chars += data.instructions.length;
  if (data.system) addContent(data.system);
  const gemSys = data.systemInstruction || data.system_instruction;
  if (gemSys?.parts) addContent(gemSys.parts);
  if (Array.isArray(data.tools)) chars += JSON.stringify(data.tools).length;
  if (Array.isArray(data.messages)) {
    for (const m of data.messages) {
      if (!m || typeof m !== "object") continue;
      addContent(m.content);
      if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length;
    }
  }
  if (Array.isArray(data.input)) {
    for (const item of data.input) {
      if (!item || typeof item !== "object") continue;
      addContent(item.content);
      if (typeof item.output === "string") chars += item.output.length;
      if (typeof item.arguments === "string") chars += item.arguments.length;
    }
  }
  if (Array.isArray(data.contents)) {
    for (const item of data.contents) {
      if (!item || typeof item !== "object") continue;
      addContent(item.parts);
    }
  }
  return Math.ceil(chars / 4);
}

function pruneText(text, minPruneChars, smartStubs = true, stubMaxChars = 360) {
  if (text.length <= minPruneChars) return { text, savedChars: 0, pruned: false };
  const bare = `[llmdiet pruned older tool output: ${text.length} chars]`;
  if (!smartStubs || stubMaxChars <= 0) {
    return { text: bare, savedChars: Math.max(0, text.length - bare.length), pruned: true };
  }
  const facts = extractKeyFacts(text, stubMaxChars);
  if (!facts) {
    return { text: bare, savedChars: Math.max(0, text.length - bare.length), pruned: true };
  }
  const smart = `[llmdiet pruned older tool output: ${text.length} chars | key facts]:\n${facts}`;
  const out = smart.length < Math.floor(text.length * 0.85) ? smart : bare;
  return { text: out, savedChars: Math.max(0, text.length - out.length), pruned: true };
}

/**
 * Extracts a normalized error signature from tool output text.
 * Returns null if the output does not look like a failure (so normal progress resets streak).
 */
export function extractErrorSignature(text) {
  if (typeof text !== "string" || !text) return null;
  if (text.startsWith("[llmdiet pruned older tool output:")) return null;
  if (!ERROR_RE.test(text)) return null;

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const errLines = lines.filter((l) => ERROR_RE.test(l)).slice(0, 2);
  const raw = (errLines.length > 0 ? errLines : lines.slice(-2)).join(" | ");

  return raw
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/0x[0-9a-f]+/g, "<hex>")
    .replace(/\b[0-9a-f]{12,}\b/g, "<id>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .slice(0, 180)
    .trim();
}

function normalizeVolatile(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\bses_[a-z0-9]{8,}\b/g, "<ses>")
    .replace(/0x[0-9a-f]+/g, "<hex>")
    .replace(/\b[0-9a-f]{12,}\b/g, "<id>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .slice(0, 200)
    .trim();
}

const READ_TOOL_RE = /^(read|read_file|view_file|cat|open_file|file_read|fs_read)$/i;
const SEARCH_ONLY_TOOL_RE = /^(grep|glob|find|search|list|list_dir|ls|find_by_name|grep_search)$/i;

function parseReadCall(name, rawArgs) {
  if (!READ_TOOL_RE.test(name)) return null;
  let obj;
  try {
    obj = JSON.parse(rawArgs || "{}");
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const rawPath = obj.filePath || obj.path || obj.file || obj.filename || obj.target || "";
  if (!rawPath || typeof rawPath !== "string") return null;
  const normPath = rawPath.replace(/\\/g, "/").toLowerCase().trim();

  const off = Number(obj.offset ?? obj.startLine ?? obj.StartLine ?? obj.start_line);
  const lim = Number(obj.limit);
  const endL = Number(obj.endLine ?? obj.EndLine ?? obj.end_line);

  let start = Number.isFinite(off) && off > 0 ? off : 1;
  let end = Infinity;
  if (Number.isFinite(endL) && endL >= start) {
    end = endL;
  } else if (Number.isFinite(lim) && lim > 0) {
    end = start + lim - 1;
  }
  return { path: normPath, start, end };
}

function rangesOverlapMeaningfully(a, b) {
  const overlapStart = Math.max(a.start, b.start);
  const overlapEnd = Math.min(a.end, b.end);
  if (overlapEnd < overlapStart) return false;
  if (!Number.isFinite(a.end) || !Number.isFinite(b.end)) return true;
  const overlapLines = overlapEnd - overlapStart + 1;
  const newSpan = Math.max(1, a.end - a.start + 1);
  return overlapLines >= 5 || overlapLines / newSpan >= 0.25;
}

/**
 * Detects read-thrash loops: repeatedly re-reading overlapping line ranges
 * of the same unchanged file(s) with zero edits/writes/commands in between.
 * Non-overlapping pagination (1-100, 101-200) is allowed, and any mutating/exec
 * tool call resets the tracker completely.
 */
export function detectReadThrashLoop(messages) {
  const seenByFile = new Map();
  let redundantReads = 0;
  let hotFile = null;

  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    for (const tc of m.tool_calls) {
      const name = tc?.function?.name || tc?.name || "";
      const args = String(tc?.function?.arguments || "").trim();
      if (!name) continue;

      const parsed = parseReadCall(name, args);
      if (parsed) {
        const ranges = seenByFile.get(parsed.path) || [];
        const overlaps = ranges.some((r) => rangesOverlapMeaningfully(parsed, r));
        if (overlaps) {
          redundantReads++;
          hotFile = parsed.path;
        }
        ranges.push({ start: parsed.start, end: parsed.end });
        seenByFile.set(parsed.path, ranges);
      } else if (!SEARCH_ONLY_TOOL_RE.test(name)) {
        // Any edit, write, bash, execute, or other state-changing tool resets thrash counter
        seenByFile.clear();
        redundantReads = 0;
        hotFile = null;
      }
    }
  }
  return { streak: redundantReads, file: hotFile };
}

/**
 * Detects silent repeat-call doom loops: consecutive assistant tool calls
 * with identical (tool_name + exact arguments + normalized tool output),
 * even when every call succeeds with no error string.
 */
export function detectRepeatCallLoop(messages) {
  const toolOutById = new Map();
  for (const m of messages) {
    if (m?.role === "tool" && m.tool_call_id) {
      const c = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n")
          : "";
      if (!c.startsWith("[llmdiet pruned")) {
        toolOutById.set(m.tool_call_id, c);
      }
    }
  }

  let streak = 0;
  let lastSig = null;

  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    for (const tc of m.tool_calls) {
      const name = tc?.function?.name || tc?.name || "";
      const args = String(tc?.function?.arguments || "").trim();
      const rawOut = tc?.id && toolOutById.has(tc.id) ? toolOutById.get(tc.id) : null;
      if (!name || rawOut === null) continue;

      const sig = `${name}|${args}|${normalizeVolatile(rawOut)}`;
      if (sig === lastSig) {
        streak++;
      } else {
        lastSig = sig;
        streak = 1;
      }
    }
  }
  return { streak, signature: lastSig };
}

/**
 * Computes consecutive trailing identical error streak across tool outputs.
 * Different errors reset the streak to 1 (real debugging progress is never penalized).
 */
export function detectErrorLoop(toolTexts) {
  let streak = 0;
  let lastSig = null;

  for (const txt of toolTexts) {
    const sig = extractErrorSignature(txt);
    if (!sig) {
      // Non-error output or pruned stub resets active streak
      if (typeof txt === "string" && !txt.startsWith("[llmdiet pruned")) {
        streak = 0;
        lastSig = null;
      }
      continue;
    }
    if (sig === lastSig) {
      streak++;
    } else {
      lastSig = sig;
      streak = 1;
    }
  }
  return { streak, signature: lastSig };
}

function appendSystemOrUserNudge(messages, text) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user" || m?.role === "tool") {
      if (typeof m.content === "string") {
        if (!m.content.includes(text.slice(0, 24))) {
          m.content = `${m.content}\n\n${text}`;
        }
        return;
      }
      if (Array.isArray(m.content)) {
        m.content = [...m.content, { type: "text", text: `\n\n${text}` }];
        return;
      }
    }
  }
  messages.push({ role: "user", content: text });
}

function injectDirective(messages, mode) {
  const directive = DIRECTIVES[mode];
  if (!directive) return;

  if (messages[0]?.role === "system") {
    const sys = messages[0].content;
    if (typeof sys === "string" && !sys.includes("[LLMDIET PROTOCOL]")) {
      messages[0].content = `${sys}\n\n${directive}`;
    } else if (Array.isArray(sys)) {
      const hasIt = sys.some((p) => typeof p?.text === "string" && p.text.includes("[LLMDIET PROTOCOL]"));
      if (!hasIt) {
        messages[0].content = [...sys, { type: "text", text: directive }];
      }
    }
  } else {
    messages.unshift({ role: "system", content: directive });
  }

  const nudge = REMINDERS[mode];
  if (nudge) {
    // Only attach to the latest user message (never tool messages) so
    // tool-loop turns keep 90%+ KV-cache prefix hits.
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role === "user") {
        if (typeof m.content === "string" && !m.content.includes("[llmdiet:")) {
          m.content = `${m.content}\n\n${nudge}`;
        } else if (Array.isArray(m.content)) {
          const has = m.content.some((p) => typeof p?.text === "string" && p.text.includes("[llmdiet:"));
          if (!has) m.content = [...m.content, { type: "text", text: `\n${nudge}` }];
        }
        break;
      }
    }
  }
}

/**
 * Detects alternating (ping-pong) tool-call cycles of period 2 or 3
 * (e.g. A -> B -> A -> B -> A -> B, or A -> B -> C -> A -> B -> C).
 * Period-1 identical repeats are handled by detectRepeatCallLoop.
 */
export function detectPingPongLoop(messages) {
  const toolOutById = new Map();
  for (const m of messages) {
    if (m?.role === "tool" && m.tool_call_id) {
      const c = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n")
          : "";
      if (!c.startsWith("[llmdiet pruned")) {
        toolOutById.set(m.tool_call_id, c);
      }
    }
  }

  const sigs = [];
  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    for (const tc of m.tool_calls) {
      const name = tc?.function?.name || tc?.name || "";
      const rawArgs = String(tc?.function?.arguments || "").trim();
      const rawOut = tc?.id && toolOutById.has(tc.id) ? toolOutById.get(tc.id) : null;
      if (!name || rawOut === null) continue;
      let normArgs = rawArgs;
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          normArgs = JSON.stringify(parsed, Object.keys(parsed).sort());
        }
      } catch {
        // keep rawArgs
      }
      sigs.push(`${name}|${normArgs}|${normalizeVolatile(rawOut)}`);
    }
  }

  let bestCycles = 0;
  let bestPeriod = 0;
  for (const p of [2, 3]) {
    if (sigs.length < p * 2) continue;
    const tail = sigs.slice(-p);
    // Skip if all elements in period are identical (that's period-1, not ping-pong)
    if (new Set(tail).size < 2) continue;

    let matches = 0;
    for (let i = sigs.length - 1; i >= p; i--) {
      if (sigs[i] === sigs[i - p]) matches++;
      else break;
    }
    const cycles = Math.floor(matches / p) + 1;
    if (cycles >= 2 && cycles > bestCycles) {
      bestCycles = cycles;
      bestPeriod = p;
    }
  }
  return { cycles: bestCycles, period: bestPeriod };
}

/**
 * Lightweight cross-request memory to survive OpenCode/client compactions.
 * Tracks newly-seen tool_call IDs so overlapping re-reads across compaction
 * boundaries are still caught, while resetting immediately on any edit/write/exec
 * or after 15 minutes of inactivity.
 */
export function createSessionMemory(ttlMs = 15 * 60 * 1000) {
  return {
    ttlMs,
    lastUpdated: 0,
    seenCallIds: new Set(),
    rangesByFile: new Map(),
    redundantReads: 0,
    hotFile: null
  };
}

function updateSessionReadThrash(memory, messages, now = Date.now()) {
  if (!memory) return { streak: 0, file: null };
  if (memory.lastUpdated && now - memory.lastUpdated > memory.ttlMs) {
    memory.seenCallIds.clear();
    memory.rangesByFile.clear();
    memory.redundantReads = 0;
    memory.hotFile = null;
  }
  memory.lastUpdated = now;

  for (const m of messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    for (const tc of m.tool_calls) {
      const id = tc?.id;
      if (!id || memory.seenCallIds.has(id)) continue;
      memory.seenCallIds.add(id);
      if (memory.seenCallIds.size > 600) {
        const first = memory.seenCallIds.values().next().value;
        memory.seenCallIds.delete(first);
      }

      const name = tc?.function?.name || tc?.name || "";
      const args = String(tc?.function?.arguments || "").trim();
      if (!name) continue;

      const parsed = parseReadCall(name, args);
      if (parsed) {
        const ranges = memory.rangesByFile.get(parsed.path) || [];
        if (ranges.some((r) => rangesOverlapMeaningfully(parsed, r))) {
          memory.redundantReads++;
          memory.hotFile = parsed.path;
        }
        ranges.push({ start: parsed.start, end: parsed.end });
        memory.rangesByFile.set(parsed.path, ranges);
      } else if (!SEARCH_ONLY_TOOL_RE.test(name)) {
        memory.rangesByFile.clear();
        memory.redundantReads = 0;
        memory.hotFile = null;
      }
    }
  }
  return { streak: memory.redundantReads, file: memory.hotFile };
}

function isAnthropicMessagesPayload(data) {
  if (!Array.isArray(data.messages)) return false;
  if (typeof data.system === "string" || Array.isArray(data.system)) return true;
  for (const m of data.messages) {
    if (!Array.isArray(m?.content)) continue;
    for (const b of m.content) {
      if (b && (b.type === "tool_result" || b.type === "tool_use" || b.type === "thinking" || b.type === "redacted_thinking")) {
        return true;
      }
    }
  }
  return false;
}

function evaluateLoopBreakers(turnMsgs, turnToolTexts, opts, sessionMemory) {
  const errLoop = turnToolTexts.length >= opts.loopSoft ? detectErrorLoop(turnToolTexts) : { streak: 0 };
  const repLoop = turnToolTexts.length >= opts.loopSoft ? detectRepeatCallLoop(turnMsgs) : { streak: 0 };
  const inReqRead = detectReadThrashLoop(turnMsgs);
  const memRead = updateSessionReadThrash(sessionMemory, turnMsgs);
  const readLoop = memRead.streak >= inReqRead.streak ? memRead : inReqRead;
  const ppLoop = detectPingPongLoop(turnMsgs);

  const errHard = errLoop.streak >= opts.loopHard;
  const repHard = repLoop.streak >= opts.loopHard;
  const readHard = readLoop.streak >= opts.readThrashHard;
  const ppHard = ppLoop.cycles >= opts.pingPongHard;

  const errSoft = errLoop.streak >= opts.loopSoft;
  const repSoft = repLoop.streak >= opts.loopSoft;
  const readSoft = readLoop.streak >= opts.readThrashSoft;
  const ppSoft = ppLoop.cycles >= opts.pingPongSoft;

  if (errHard || repHard || readHard || ppHard) {
    if (ppHard && !errHard && !repHard) {
      return {
        action: "hard_break",
        streak: ppLoop.cycles,
        kind: "ping_pong",
        nudge: `[LLMDIET CIRCUIT-BREAKER]: Detected ${ppLoop.cycles}x alternating period-${ppLoop.period} ping-pong loop. Tools are paused for this turn. Summarize (1) what is verified working, (2) why the oscillating steps aren't converging, and (3) what strategy change or human input is needed.`
      };
    }
    if (readHard && !errHard && !repHard) {
      return {
        action: "hard_break",
        streak: readLoop.streak,
        kind: "read_thrash",
        nudge: `[LLMDIET CIRCUIT-BREAKER]: Re-read overlapping lines of unchanged file(s) ${readLoop.streak}x without any edit or command. Tools are paused for this turn to stop a read-thrash loop. Summarize (1) what you know from the code, (2) the exact change or test needed next, and (3) any blocker for the user.`
      };
    }
    const isRepeat = repLoop.streak > errLoop.streak;
    const streak = Math.max(errLoop.streak, repLoop.streak);
    const kindLabel = isRepeat ? "identical tool call" : "identical failure";
    return {
      action: "hard_break",
      streak,
      kind: isRepeat ? "repeat_call" : "error",
      nudge: `[LLMDIET CIRCUIT-BREAKER]: ${kindLabel} repeated ${streak}x in a row. Tools are paused for this turn to stop a doom loop. Summarize (1) what is verified working, (2) the exact blocker, and (3) what human input or strategy change is needed, then stop.`
    };
  }

  if (errSoft || repSoft || readSoft || ppSoft) {
    if (ppSoft && !errSoft && !repSoft) {
      return {
        action: "soft_pivot",
        streak: ppLoop.cycles,
        kind: "ping_pong",
        nudge: `[LLMDIET LOOP-BREAKER]: Alternating period-${ppLoop.period} cycle repeated ${ppLoop.cycles}x. Stop oscillating between the same actions — diagnose the root cause and pick a different approach or report status.`
      };
    }
    if (readSoft && !errSoft && !repSoft) {
      return {
        action: "soft_pivot",
        streak: readLoop.streak,
        kind: "read_thrash",
        nudge: `[LLMDIET LOOP-BREAKER]: Re-read overlapping lines of unchanged file(s) ${readLoop.streak}x without editing or running a command. Stop re-reading — you already have the code. Make an edit, run a test, or report status to the user.`
      };
    }
    const isRepeat = repLoop.streak > errLoop.streak;
    const streak = Math.max(errLoop.streak, repLoop.streak);
    const kindLabel = isRepeat ? "identical tool call" : "identical failure";
    return {
      action: "soft_pivot",
      streak,
      kind: isRepeat ? "repeat_call" : "error",
      nudge: `[LLMDIET LOOP-BREAKER]: Same ${kindLabel} repeated ${streak}x in a row. Stop repeating the exact same action. Diagnose why you are repeating it and pivot to a different step or report status to the user.`
    };
  }

  const isRepeat = repLoop.streak > errLoop.streak;
  return {
    action: "none",
    streak: Math.max(errLoop.streak, repLoop.streak),
    kind: isRepeat ? "repeat_call" : "error",
    nudge: null
  };
}

function optimizeToolText(text, isStale, opts, stats) {
  if (typeof text !== "string") return text;
  if (isStale) {
    const r = pruneText(text, opts.minPruneChars, opts.smartStubs, opts.stubMaxChars);
    if (r.pruned) {
      stats.savedChars += r.savedChars;
      stats.prunedTools++;
      return r.text;
    }
    return text;
  }
  let cur = text;
  if (opts.foldLogs) {
    const rf = foldToolOutput(cur);
    if (rf.folded) {
      cur = rf.text;
      stats.savedChars += rf.savedChars;
      stats.foldedTools++;
    }
  }
  if (opts.maxToolChars > 0) {
    const rt = truncateText(cur, opts.maxToolChars);
    if (rt.truncated) {
      cur = rt.text;
      stats.savedChars += rt.savedChars;
      stats.truncatedTools++;
    }
  }
  return cur;
}

function optimizeAnthropicMessages(data, opts, stats, allowStalePrune, sessionMemory) {
  const msgs = data.messages;
  const directive = DIRECTIVES[opts.mode];
  if (directive) {
    if (!data.system) {
      data.system = directive;
    } else if (typeof data.system === "string") {
      if (!data.system.includes("[LLMDIET PROTOCOL]")) {
        data.system = `${data.system}\n\n${directive}`;
      }
    } else if (Array.isArray(data.system)) {
      const has = data.system.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.includes("[LLMDIET PROTOCOL]"));
      if (!has) {
        data.system.push({ type: "text", text: directive });
      }
    }
  }

  const isHumanUser = (m) => {
    if (m?.role !== "user") return false;
    if (typeof m.content === "string") return true;
    if (!Array.isArray(m.content)) return false;
    return !m.content.some((b) => b?.type === "tool_result");
  };
  let lastHumanIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (isHumanUser(msgs[i])) {
      lastHumanIdx = i;
      break;
    }
  }
  const isFreshHumanTurn = lastHumanIdx === msgs.length - 1;
  if (isFreshHumanTurn && sessionMemory) {
    sessionMemory.rangesByFile.clear();
    sessionMemory.redundantReads = 0;
    sessionMemory.hotFile = null;
  }

  if (opts.loopBreaker && !isFreshHumanTurn) {
    const turnPseudo = [];
    const turnToolTexts = [];
    for (let i = Math.max(0, lastHumanIdx + 1); i < msgs.length; i++) {
      const m = msgs[i];
      if (!Array.isArray(m?.content)) continue;
      if (m.role === "assistant") {
        const tcs = [];
        for (const b of m.content) {
          if (b?.type === "tool_use" && b.name) {
            tcs.push({ id: b.id, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
          }
        }
        if (tcs.length > 0) turnPseudo.push({ role: "assistant", tool_calls: tcs });
      } else if (m.role === "user") {
        for (const b of m.content) {
          if (b?.type === "tool_result") {
            const txt = typeof b.content === "string"
              ? b.content
              : Array.isArray(b.content)
                ? b.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n")
                : "";
            turnToolTexts.push(txt);
            turnPseudo.push({ role: "tool", tool_call_id: b.tool_use_id, content: txt });
          }
        }
      }
    }
    const loopRes = evaluateLoopBreakers(turnPseudo, turnToolTexts, opts, sessionMemory);
    stats.loopAction = loopRes.action;
    stats.loopStreak = loopRes.streak;
    stats.loopKind = loopRes.kind;
    if (loopRes.action === "hard_break" && Array.isArray(data.tools) && data.tools.length > 0) {
      data.tool_choice = { type: "none" };
    }
    if (loopRes.nudge) {
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === "user") {
          const target = msgs[i];
          if (typeof target.content === "string") {
            target.content = [
              { type: "text", text: target.content },
              { type: "text", text: loopRes.nudge }
            ];
          } else if (Array.isArray(target.content)) {
            target.content.push({ type: "text", text: loopRes.nudge });
          }
          break;
        }
      }
    }
  }

  const resultRefs = [];
  for (let i = 0; i < msgs.length; i++) {
    if (!Array.isArray(msgs[i]?.content)) continue;
    for (let j = 0; j < msgs[i].content.length; j++) {
      if (msgs[i].content[j]?.type === "tool_result") {
        resultRefs.push(`${i}:${j}`);
      }
    }
  }
  const candidateStale = computeStaleIndices(resultRefs, opts.keepRecentTools, opts.pruneBatch);
  const staleSet = allowStalePrune ? candidateStale : new Set();
  if (!allowStalePrune && candidateStale.size > 0) stats.pruningDeferred = true;

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m || !Array.isArray(m.content)) continue;

    // Strip historical thinking blocks strictly before last human turn (preserves current-turn thinking signatures)
    if (opts.stripReasoning && m.role === "assistant" && i < lastHumanIdx) {
      const kept = [];
      for (const b of m.content) {
        if (b?.type === "thinking" && typeof b.thinking === "string") {
          stats.savedChars += b.thinking.length;
          stats.strippedReasoning++;
        } else {
          kept.push(b);
        }
      }
      if (kept.length > 0) m.content = kept;
    }

    for (let j = 0; j < m.content.length; j++) {
      const b = m.content[j];
      if (!b || typeof b !== "object") continue;

      if (opts.stripImages && b.type === "image") {
        stats.savedChars += JSON.stringify(b).length;
        stats.strippedImages++;
        m.content[j] = { type: "text", text: "[llmdiet: image omitted — server running with vision off; inspect text/DOM/logs instead]" };
        continue;
      }

      if (b.type === "tool_result") {
        const isStale = staleSet.has(`${i}:${j}`);
        if (typeof b.content === "string") {
          b.content = optimizeToolText(b.content, isStale, opts, stats);
        } else if (Array.isArray(b.content)) {
          for (let k = 0; k < b.content.length; k++) {
            const sub = b.content[k];
            if (opts.stripImages && sub?.type === "image") {
              stats.savedChars += JSON.stringify(sub).length;
              stats.strippedImages++;
              b.content[k] = { type: "text", text: "[llmdiet: image omitted — server running with vision off; inspect text/DOM/logs instead]" };
            } else if (sub?.type === "text" && typeof sub.text === "string") {
              sub.text = optimizeToolText(sub.text, isStale, opts, stats);
            }
          }
        }
      }
    }
  }
}

function optimizeGeminiContents(data, opts, stats, allowStalePrune, sessionMemory) {
  const contents = data.contents;
  const directive = DIRECTIVES[opts.mode];
  if (directive) {
    const key = data.system_instruction ? "system_instruction" : "systemInstruction";
    if (!data[key]) {
      data[key] = { parts: [{ text: directive }] };
    } else if (Array.isArray(data[key].parts)) {
      const has = data[key].parts.some((p) => typeof p?.text === "string" && p.text.includes("[LLMDIET PROTOCOL]"));
      if (!has) data[key].parts.push({ text: directive });
    }
  }

  const isHumanUser = (c) => {
    const role = c?.role || "user";
    if (role !== "user" || !Array.isArray(c?.parts)) return false;
    return !c.parts.some((p) => p?.functionResponse);
  };
  let lastHumanIdx = -1;
  for (let i = contents.length - 1; i >= 0; i--) {
    if (isHumanUser(contents[i])) {
      lastHumanIdx = i;
      break;
    }
  }
  const isFreshHumanTurn = lastHumanIdx === contents.length - 1;
  if (isFreshHumanTurn && sessionMemory) {
    sessionMemory.rangesByFile.clear();
    sessionMemory.redundantReads = 0;
    sessionMemory.hotFile = null;
  }

  if (opts.loopBreaker && !isFreshHumanTurn) {
    const turnPseudo = [];
    const turnToolTexts = [];
    const pendingByName = new Map();
    let callSeq = 0;
    for (let i = Math.max(0, lastHumanIdx + 1); i < contents.length; i++) {
      const c = contents[i];
      if (!Array.isArray(c?.parts)) continue;
      if (c.role === "model") {
        const tcs = [];
        for (const p of c.parts) {
          if (p?.functionCall?.name) {
            const id = `g_${++callSeq}`;
            tcs.push({ id, function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) } });
            const q = pendingByName.get(p.functionCall.name) || [];
            q.push(id);
            pendingByName.set(p.functionCall.name, q);
          }
        }
        if (tcs.length > 0) turnPseudo.push({ role: "assistant", tool_calls: tcs });
      } else {
        for (const p of c.parts) {
          if (p?.functionResponse) {
            const name = p.functionResponse.name || "";
            const q = pendingByName.get(name);
            const id = q && q.length > 0 ? q.shift() : `g_orphan_${++callSeq}`;
            const resp = p.functionResponse.response;
            const txt = typeof resp === "string"
              ? resp
              : resp && typeof resp === "object"
                ? Object.values(resp).filter((v) => typeof v === "string").join("\n") || JSON.stringify(resp)
                : "";
            turnToolTexts.push(txt);
            turnPseudo.push({ role: "tool", tool_call_id: id, content: txt });
          }
        }
      }
    }
    const loopRes = evaluateLoopBreakers(turnPseudo, turnToolTexts, opts, sessionMemory);
    stats.loopAction = loopRes.action;
    stats.loopStreak = loopRes.streak;
    stats.loopKind = loopRes.kind;
    if (loopRes.action === "hard_break" && Array.isArray(data.tools) && data.tools.length > 0) {
      data.toolConfig = { ...(data.toolConfig || {}), functionCallingConfig: { mode: "NONE" } };
    }
    if (loopRes.nudge) {
      for (let i = contents.length - 1; i >= 0; i--) {
        if ((contents[i]?.role || "user") === "user" && Array.isArray(contents[i]?.parts)) {
          contents[i].parts.push({ text: loopRes.nudge });
          break;
        }
      }
    }
  }

  const respRefs = [];
  for (let i = 0; i < contents.length; i++) {
    if (!Array.isArray(contents[i]?.parts)) continue;
    for (let j = 0; j < contents[i].parts.length; j++) {
      if (contents[i].parts[j]?.functionResponse) {
        respRefs.push(`${i}:${j}`);
      }
    }
  }
  const candidateStale = computeStaleIndices(respRefs, opts.keepRecentTools, opts.pruneBatch);
  const staleSet = allowStalePrune ? candidateStale : new Set();
  if (!allowStalePrune && candidateStale.size > 0) stats.pruningDeferred = true;

  for (let i = 0; i < contents.length; i++) {
    const c = contents[i];
    if (!c || !Array.isArray(c.parts)) continue;

    // Strip unsigned historical thought parts strictly before last human turn (never touch thoughtSignature!)
    if (opts.stripReasoning && c.role === "model" && i < lastHumanIdx) {
      const kept = [];
      for (const p of c.parts) {
        if (p?.thought === true && !p.thoughtSignature && typeof p.text === "string") {
          stats.savedChars += p.text.length;
          stats.strippedReasoning++;
        } else {
          kept.push(p);
        }
      }
      if (kept.length > 0) c.parts = kept;
    }

    for (let j = 0; j < c.parts.length; j++) {
      const p = c.parts[j];
      if (!p || typeof p !== "object") continue;

      const inlineImg = p.inlineData || p.inline_data;
      if (opts.stripImages && inlineImg && String(inlineImg.mimeType || inlineImg.mime_type || "").startsWith("image/")) {
        stats.savedChars += JSON.stringify(p).length;
        stats.strippedImages++;
        c.parts[j] = { text: "[llmdiet: image omitted — server running with vision off; inspect text/DOM/logs instead]" };
        continue;
      }

      if (p.functionResponse && p.functionResponse.response && typeof p.functionResponse.response === "object") {
        const isStale = staleSet.has(`${i}:${j}`);
        const resp = p.functionResponse.response;
        for (const k of Object.keys(resp)) {
          if (typeof resp[k] === "string") {
            resp[k] = optimizeToolText(resp[k], isStale, opts, stats);
          }
        }
      }
    }
  }
}

/**
 * Optimizes an OpenAI Chat Completions, OpenAI Responses, Anthropic Messages,
 * or Google Gemini GenerateContent payload in place.
 * Optional sessionMemory preserves read-thrash detection across client compactions.
 * Returns { data, stats }.
 */
export function optimizePayload(data, userOpts = {}, sessionMemory = null) {
  const opts = { ...DEFAULT_OPTIONS, ...userOpts };
  const stats = {
    savedChars: 0,
    estSavedTokens: 0,
    prunedTools: 0,
    foldedTools: 0,
    truncatedTools: 0,
    strippedReasoning: 0,
    strippedImages: 0,
    estInputTokens: 0,
    pruningDeferred: false,
    loopStreak: 0,
    loopAction: "none" // "none" | "soft_pivot" | "hard_break"
  };

  if (!data || typeof data !== "object") return { data, stats };

  stats.estInputTokens = estimatePayloadTokens(data);
  const allowStalePrune = !opts.pruneAboveTokens || stats.estInputTokens >= opts.pruneAboveTokens;

  // Handle Anthropic /v1/messages vs OpenAI /v1/chat/completions (`messages` array)
  if (Array.isArray(data.messages) && data.messages.length > 0 && isAnthropicMessagesPayload(data)) {
    optimizeAnthropicMessages(data, opts, stats, allowStalePrune, sessionMemory);
  } else if (Array.isArray(data.messages) && data.messages.length > 0) {
    const msgs = data.messages;
    injectDirective(msgs, opts.mode);

    const toolIndices = [];
    const rawToolTexts = [];
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i]?.role === "tool") {
        toolIndices.push(i);
        const c = msgs[i].content;
        if (typeof c === "string") rawToolTexts.push(c);
        else if (Array.isArray(c)) {
          rawToolTexts.push(c.filter((p) => p?.type === "text").map((p) => p.text).join("\n"));
        }
      }
    }

    // Run all 5 loop detectors BEFORE pruning, scoped to the current user turn
    // so human intervention immediately unlocks tools after a circuit-breaker trip.
    const lastUserIdx = (() => {
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === "user") return i;
      }
      return -1;
    })();
    const isFreshUserTurn = lastUserIdx === msgs.length - 1;
    if (isFreshUserTurn && sessionMemory) {
      sessionMemory.rangesByFile.clear();
      sessionMemory.redundantReads = 0;
      sessionMemory.hotFile = null;
    }

    if (opts.loopBreaker && !isFreshUserTurn) {
      const turnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const turnToolTexts = [];
      for (let i = Math.max(0, lastUserIdx + 1); i < msgs.length; i++) {
        if (msgs[i]?.role === "tool") {
          const c = msgs[i].content;
          if (typeof c === "string") turnToolTexts.push(c);
          else if (Array.isArray(c)) {
            turnToolTexts.push(c.filter((p) => p?.type === "text").map((p) => p.text).join("\n"));
          }
        }
      }

      const errLoop = turnToolTexts.length >= opts.loopSoft ? detectErrorLoop(turnToolTexts) : { streak: 0 };
      const repLoop = turnToolTexts.length >= opts.loopSoft ? detectRepeatCallLoop(turnMsgs) : { streak: 0 };
      const inReqRead = detectReadThrashLoop(turnMsgs);
      const memRead = updateSessionReadThrash(sessionMemory, turnMsgs);
      const readLoop = memRead.streak >= inReqRead.streak ? memRead : inReqRead;
      const ppLoop = detectPingPongLoop(turnMsgs);

      const errHard = errLoop.streak >= opts.loopHard;
      const repHard = repLoop.streak >= opts.loopHard;
      const readHard = readLoop.streak >= opts.readThrashHard;
      const ppHard = ppLoop.cycles >= opts.pingPongHard;

      const errSoft = errLoop.streak >= opts.loopSoft;
      const repSoft = repLoop.streak >= opts.loopSoft;
      const readSoft = readLoop.streak >= opts.readThrashSoft;
      const ppSoft = ppLoop.cycles >= opts.pingPongSoft;

      if (errHard || repHard || readHard || ppHard) {
        stats.loopAction = "hard_break";
        if (Array.isArray(data.tools) && data.tools.length > 0) {
          data.tool_choice = "none";
        }
        if (ppHard && !errHard && !repHard) {
          stats.loopStreak = ppLoop.cycles;
          stats.loopKind = "ping_pong";
          appendSystemOrUserNudge(
            msgs,
            `[LLMDIET CIRCUIT-BREAKER]: Detected ${ppLoop.cycles}x alternating period-${ppLoop.period} ping-pong loop. Tools are paused for this turn. Summarize (1) what is verified working, (2) why the oscillating steps aren't converging, and (3) what strategy change or human input is needed.`
          );
        } else if (readHard && !errHard && !repHard) {
          stats.loopStreak = readLoop.streak;
          stats.loopKind = "read_thrash";
          appendSystemOrUserNudge(
            msgs,
            `[LLMDIET CIRCUIT-BREAKER]: Re-read overlapping lines of unchanged file(s) ${readLoop.streak}x without any edit or command. Tools are paused for this turn to stop a read-thrash loop. Summarize (1) what you know from the code, (2) the exact change or test needed next, and (3) any blocker for the user.`
          );
        } else {
          const isRepeat = repLoop.streak > errLoop.streak;
          const streak = Math.max(errLoop.streak, repLoop.streak);
          const kind = isRepeat ? "identical tool call" : "identical failure";
          stats.loopStreak = streak;
          stats.loopKind = isRepeat ? "repeat_call" : "error";
          appendSystemOrUserNudge(
            msgs,
            `[LLMDIET CIRCUIT-BREAKER]: ${kind} repeated ${streak}x in a row. Tools are paused for this turn to stop a doom loop. Summarize (1) what is verified working, (2) the exact blocker, and (3) what human input or strategy change is needed, then stop.`
          );
        }
      } else if (errSoft || repSoft || readSoft || ppSoft) {
        stats.loopAction = "soft_pivot";
        if (ppSoft && !errSoft && !repSoft) {
          stats.loopStreak = ppLoop.cycles;
          stats.loopKind = "ping_pong";
          appendSystemOrUserNudge(
            msgs,
            `[LLMDIET LOOP-BREAKER]: Alternating period-${ppLoop.period} cycle repeated ${ppLoop.cycles}x. Stop oscillating between the same actions — diagnose the root cause and pick a different approach or report status.`
          );
        } else if (readSoft && !errSoft && !repSoft) {
          stats.loopStreak = readLoop.streak;
          stats.loopKind = "read_thrash";
          appendSystemOrUserNudge(
            msgs,
            `[LLMDIET LOOP-BREAKER]: Re-read overlapping lines of unchanged file(s) ${readLoop.streak}x without editing or running a command. Stop re-reading — you already have the code. Make an edit, run a test, or report status to the user.`
          );
        } else {
          const isRepeat = repLoop.streak > errLoop.streak;
          const streak = Math.max(errLoop.streak, repLoop.streak);
          const kind = isRepeat ? "identical tool call" : "identical failure";
          stats.loopStreak = streak;
          stats.loopKind = isRepeat ? "repeat_call" : "error";
          appendSystemOrUserNudge(
            msgs,
            `[LLMDIET LOOP-BREAKER]: Same ${kind} repeated ${streak}x in a row. Stop repeating the exact same action. Diagnose why you are repeating it and pivot to a different step or report status to the user.`
          );
        }
      } else {
        const isRepeat = repLoop.streak > errLoop.streak;
        stats.loopStreak = Math.max(errLoop.streak, repLoop.streak);
        stats.loopKind = isRepeat ? "repeat_call" : "error";
      }
    }

    const candidateStale = computeStaleIndices(toolIndices, opts.keepRecentTools, opts.pruneBatch);
    const staleSet = allowStalePrune ? candidateStale : new Set();
    if (!allowStalePrune && candidateStale.size > 0) stats.pruningDeferred = true;

    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || typeof m !== "object") continue;

      if (opts.stripReasoning && typeof m.reasoning_content === "string") {
        stats.savedChars += m.reasoning_content.length;
        stats.strippedReasoning++;
        delete m.reasoning_content;
      }

      if (opts.stripImages && Array.isArray(m.content)) {
        m.content = m.content.map((part) => {
          if (part && (part.type === "image_url" || part.type === "input_image" || part.type === "image")) {
            const rawLen = JSON.stringify(part).length;
            stats.savedChars += rawLen;
            stats.strippedImages++;
            return { type: "text", text: "[llmdiet: image omitted — server running with vision off; inspect text/DOM/logs instead]" };
          }
          return part;
        });
      }

      if (m.role !== "tool") continue;

      if (typeof m.content === "string") {
        if (staleSet.has(i)) {
          const r = pruneText(m.content, opts.minPruneChars, opts.smartStubs, opts.stubMaxChars);
          if (r.pruned) {
            m.content = r.text;
            stats.savedChars += r.savedChars;
            stats.prunedTools++;
          }
        } else {
          if (opts.foldLogs) {
            const rf = foldToolOutput(m.content);
            if (rf.folded) {
              m.content = rf.text;
              stats.savedChars += rf.savedChars;
              stats.foldedTools++;
            }
          }
          if (opts.maxToolChars > 0) {
            const r = truncateText(m.content, opts.maxToolChars);
            if (r.truncated) {
              m.content = r.text;
              stats.savedChars += r.savedChars;
              stats.truncatedTools++;
            }
          }
        }
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part?.type === "text" && typeof part.text === "string") {
            if (staleSet.has(i)) {
              const r = pruneText(part.text, opts.minPruneChars, opts.smartStubs, opts.stubMaxChars);
              if (r.pruned) {
                part.text = r.text;
                stats.savedChars += r.savedChars;
                stats.prunedTools++;
              }
            } else {
              if (opts.foldLogs) {
                const rf = foldToolOutput(part.text);
                if (rf.folded) {
                  part.text = rf.text;
                  stats.savedChars += rf.savedChars;
                  stats.foldedTools++;
                }
              }
              if (opts.maxToolChars > 0) {
                const r = truncateText(part.text, opts.maxToolChars);
                if (r.truncated) {
                  part.text = r.text;
                  stats.savedChars += r.savedChars;
                  stats.truncatedTools++;
                }
              }
            }
          }
        }
      }
    }
  }

  // Handle /v1/responses (`input` array with `function_call_output` items)
  if (Array.isArray(data.input) && data.input.length > 0) {
    const items = data.input;
    const directive = DIRECTIVES[opts.mode];
    if (directive && typeof data.instructions === "string" && !data.instructions.includes("[LLMDIET PROTOCOL]")) {
      data.instructions = `${data.instructions}\n\n${directive}`;
    } else if (directive && !data.instructions) {
      data.instructions = directive;
    }

    const outIndices = [];
    const rawOutTexts = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i]?.type === "function_call_output") {
        outIndices.push(i);
        if (typeof items[i].output === "string") rawOutTexts.push(items[i].output);
      }
    }

    const lastUserItemIdx = (() => {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i]?.role === "user") return i;
      }
      return -1;
    })();
    const isFreshUserItem = lastUserItemIdx === items.length - 1;
    const turnOutTexts = [];
    for (let i = Math.max(0, lastUserItemIdx + 1); i < items.length; i++) {
      if (items[i]?.type === "function_call_output" && typeof items[i].output === "string") {
        turnOutTexts.push(items[i].output);
      }
    }

    if (opts.loopBreaker && !isFreshUserItem && turnOutTexts.length >= opts.loopSoft) {
      const { streak } = detectErrorLoop(turnOutTexts);
      stats.loopStreak = streak;
      if (streak >= opts.loopHard) {
        stats.loopAction = "hard_break";
        if (Array.isArray(data.tools) && data.tools.length > 0) {
          data.tool_choice = "none";
        }
        data.instructions = `${data.instructions || ""}\n\n[LLMDIET CIRCUIT-BREAKER]: Identical failure repeated ${streak}x in a row. Tools are paused. Summarize what works, the exact blocker, and stop.`.trim();
      } else if (streak >= opts.loopSoft) {
        stats.loopAction = "soft_pivot";
        data.instructions = `${data.instructions || ""}\n\n[LLMDIET LOOP-BREAKER]: Same failure signature repeated ${streak}x in a row. Stop repeating the same failing attempt and pivot strategy.`.trim();
      }
    }

    const candidateStale = computeStaleIndices(outIndices, opts.keepRecentTools, opts.pruneBatch);
    const staleSet = allowStalePrune ? candidateStale : new Set();
    if (!allowStalePrune && candidateStale.size > 0) stats.pruningDeferred = true;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object") continue;

      if (opts.stripReasoning && item.type === "reasoning" && Array.isArray(item.summary)) {
        const len = JSON.stringify(item.summary).length;
        item.summary = [];
        stats.savedChars += len;
        stats.strippedReasoning++;
      }

      if (item.type === "function_call_output" && typeof item.output === "string") {
        if (staleSet.has(i)) {
          const r = pruneText(item.output, opts.minPruneChars, opts.smartStubs, opts.stubMaxChars);
          if (r.pruned) {
            item.output = r.text;
            stats.savedChars += r.savedChars;
            stats.prunedTools++;
          }
        } else {
          if (opts.foldLogs) {
            const rf = foldToolOutput(item.output);
            if (rf.folded) {
              item.output = rf.text;
              stats.savedChars += rf.savedChars;
              stats.foldedTools++;
            }
          }
          if (opts.maxToolChars > 0) {
            const r = truncateText(item.output, opts.maxToolChars);
            if (r.truncated) {
              item.output = r.text;
              stats.savedChars += r.savedChars;
              stats.truncatedTools++;
            }
          }
        }
      }
    }
  }

  // Handle Google Gemini :generateContent / :streamGenerateContent (`contents` array)
  if (Array.isArray(data.contents) && data.contents.length > 0) {
    optimizeGeminiContents(data, opts, stats, allowStalePrune, sessionMemory);
  }

  stats.estSavedTokens = Math.round(stats.savedChars / 4);
  return { data, stats };
}
