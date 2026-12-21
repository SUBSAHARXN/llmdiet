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
    "- Think internally in ultra-terse Classical Chinese (文言文) to minimize reasoning tokens.",
    "- Output terse English (Caveman Mode): drop articles (a/an/the), filler, pleasantries, hedging.",
    "- Keep exact technical terms, code, JSON, file paths, and numbers untouched.",
    "- When calling tools, emit ONLY the tool call with zero prose."
  ].join("\n")
};

export const REMINDERS = {
  off: "",
  caveman: "[llmdiet: reply terse Caveman English, no filler]",
  wenyan: "[llmdiet: think briefly in Classical Chinese; reply terse Caveman English]"
};

export const DEFAULT_OPTIONS = {
  keepRecentTools: 4,
  pruneBatch: 4,
  maxToolChars: 3000,
  minPruneChars: 200,
  mode: "off",
  stripReasoning: true,
  stripImages: false,
  loopBreaker: true,
  loopSoft: 3,
  loopHard: 6,
  readThrashSoft: 4,
  readThrashHard: 8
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

function truncateText(text, maxChars) {
  if (!maxChars || text.length <= maxChars) return { text, savedChars: 0, truncated: false };
  const half = Math.floor(maxChars / 2);
  const dropped = text.length - maxChars;
  const out = `${text.slice(0, half)}\n...[llmdiet truncated ${dropped} chars]...\n${text.slice(-half)}`;
  return { text: out, savedChars: Math.max(0, text.length - out.length), truncated: true };
}

function pruneText(text, minPruneChars) {
  if (text.length <= minPruneChars) return { text, savedChars: 0, pruned: false };
  const out = `[llmdiet pruned older tool output: ${text.length} chars]`;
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
 * Optimizes an OpenAI-compatible chat/completions or responses payload in place.
 * Returns { data, stats }.
 */
export function optimizePayload(data, userOpts = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...userOpts };
  const stats = {
    savedChars: 0,
    estSavedTokens: 0,
    prunedTools: 0,
    truncatedTools: 0,
    strippedReasoning: 0,
    strippedImages: 0,
    loopStreak: 0,
    loopAction: "none" // "none" | "soft_pivot" | "hard_break"
  };

  if (!data || typeof data !== "object") return { data, stats };

  // Handle /v1/chat/completions (`messages` array)
  if (Array.isArray(data.messages) && data.messages.length > 0) {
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

    // Run error-signature, silent repeat-call, and read-thrash loop detection BEFORE pruning
    if (opts.loopBreaker && rawToolTexts.length >= Math.min(opts.loopSoft, opts.readThrashSoft)) {
      const errLoop = detectErrorLoop(rawToolTexts);
      const repLoop = detectRepeatCallLoop(msgs);
      const readLoop = detectReadThrashLoop(msgs);

      const errHard = errLoop.streak >= opts.loopHard;
      const repHard = repLoop.streak >= opts.loopHard;
      const readHard = readLoop.streak >= opts.readThrashHard;
      const errSoft = errLoop.streak >= opts.loopSoft;
      const repSoft = repLoop.streak >= opts.loopSoft;
      const readSoft = readLoop.streak >= opts.readThrashSoft;

      if (errHard || repHard || readHard) {
        stats.loopAction = "hard_break";
        if (Array.isArray(data.tools) && data.tools.length > 0) {
          data.tool_choice = "none";
        }
        if (readHard && !errHard && !repHard) {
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
      } else if (errSoft || repSoft || readSoft) {
        stats.loopAction = "soft_pivot";
        if (readSoft && !errSoft && !repSoft) {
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

    const staleSet = computeStaleIndices(toolIndices, opts.keepRecentTools, opts.pruneBatch);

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
          const r = pruneText(m.content, opts.minPruneChars);
          if (r.pruned) {
            m.content = r.text;
            stats.savedChars += r.savedChars;
            stats.prunedTools++;
          }
        } else if (opts.maxToolChars > 0) {
          const r = truncateText(m.content, opts.maxToolChars);
          if (r.truncated) {
            m.content = r.text;
            stats.savedChars += r.savedChars;
            stats.truncatedTools++;
          }
        }
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part?.type === "text" && typeof part.text === "string") {
            if (staleSet.has(i)) {
              const r = pruneText(part.text, opts.minPruneChars);
              if (r.pruned) {
                part.text = r.text;
                stats.savedChars += r.savedChars;
                stats.prunedTools++;
              }
            } else if (opts.maxToolChars > 0) {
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

    if (opts.loopBreaker && rawOutTexts.length >= opts.loopSoft) {
      const { streak } = detectErrorLoop(rawOutTexts);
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

    const staleSet = computeStaleIndices(outIndices, opts.keepRecentTools, opts.pruneBatch);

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
          const r = pruneText(item.output, opts.minPruneChars);
          if (r.pruned) {
            item.output = r.text;
            stats.savedChars += r.savedChars;
            stats.prunedTools++;
          }
        } else if (opts.maxToolChars > 0) {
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

  stats.estSavedTokens = Math.round(stats.savedChars / 4);
  return { data, stats };
}
