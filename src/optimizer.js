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

export const DEFAULT_OPTIONS = {
  keepRecentTools: 4,
  maxToolChars: 3000,
  minPruneChars: 200,
  mode: "off",
  stripReasoning: true
};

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

export const REMINDERS = {
  off: "",
  caveman: "[llmdiet: reply terse Caveman English, no filler]",
  wenyan: "[llmdiet: think briefly in Classical Chinese; reply terse Caveman English]"
};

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

  // Append a tiny recency nudge on the latest user turn to prevent long-context drift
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
    strippedReasoning: 0
  };

  if (!data || typeof data !== "object") return { data, stats };

  // Handle /v1/chat/completions (`messages` array)
  if (Array.isArray(data.messages) && data.messages.length > 0) {
    const msgs = data.messages;
    injectDirective(msgs, opts.mode);

    const toolIndices = [];
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i]?.role === "tool") toolIndices.push(i);
    }

    const staleSet =
      opts.keepRecentTools > 0 && toolIndices.length > opts.keepRecentTools
        ? new Set(toolIndices.slice(0, toolIndices.length - opts.keepRecentTools))
        : new Set();

    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || typeof m !== "object") continue;

      if (opts.stripReasoning && typeof m.reasoning_content === "string") {
        stats.savedChars += m.reasoning_content.length;
        stats.strippedReasoning++;
        delete m.reasoning_content;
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
      data.instructions = `${directive}\n\n${data.instructions}`;
    } else if (directive && !data.instructions) {
      data.instructions = directive;
    }

    const outIndices = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i]?.type === "function_call_output") outIndices.push(i);
    }

    const staleSet =
      opts.keepRecentTools > 0 && outIndices.length > opts.keepRecentTools
        ? new Set(outIndices.slice(0, outIndices.length - opts.keepRecentTools))
        : new Set();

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
