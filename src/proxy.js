import http from "node:http";
import https from "node:https";
import { optimizePayload, createSessionMemory, DEFAULT_OPTIONS } from "./optimizer.js";

const OPTIMIZABLE_PATHS = [
  "/v1/chat/completions",
  "/v1/responses",
  "/chat/completions",
  "/v1/messages",
  "/messages"
];

function isOptimizable(method, urlPath) {
  if (method !== "POST" || !urlPath) return false;
  const clean = urlPath.split("?")[0];
  if (clean.endsWith(":generateContent") || clean.endsWith(":streamGenerateContent")) return true;
  return OPTIMIZABLE_PATHS.some((p) => clean === p || clean.endsWith(p));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function formatNum(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
}

export function createProxyServer(config = {}) {
  const upstreamUrl = new URL(config.upstream || "http://127.0.0.1:8080");
  const isHttps = upstreamUrl.protocol === "https:";
  const transport = isHttps ? https : http;
  const quiet = Boolean(config.quiet);
  const optConfig = {
    keepRecentTools: config.keepRecentTools ?? DEFAULT_OPTIONS.keepRecentTools,
    pruneBatch: config.pruneBatch ?? DEFAULT_OPTIONS.pruneBatch,
    maxToolChars: config.maxToolChars ?? DEFAULT_OPTIONS.maxToolChars,
    minPruneChars: config.minPruneChars ?? DEFAULT_OPTIONS.minPruneChars,
    foldLogs: config.foldLogs ?? DEFAULT_OPTIONS.foldLogs,
    smartStubs: config.smartStubs ?? DEFAULT_OPTIONS.smartStubs,
    stubMaxChars: config.stubMaxChars ?? DEFAULT_OPTIONS.stubMaxChars,
    pruneAboveTokens: config.pruneAboveTokens ?? DEFAULT_OPTIONS.pruneAboveTokens,
    mode: config.mode ?? DEFAULT_OPTIONS.mode,
    stripReasoning: config.stripReasoning ?? DEFAULT_OPTIONS.stripReasoning,
    stripImages: config.stripImages ?? DEFAULT_OPTIONS.stripImages,
    loopBreaker: config.loopBreaker ?? DEFAULT_OPTIONS.loopBreaker,
    loopSoft: config.loopSoft ?? DEFAULT_OPTIONS.loopSoft,
    loopHard: config.loopHard ?? DEFAULT_OPTIONS.loopHard,
    readThrashSoft: config.readThrashSoft ?? DEFAULT_OPTIONS.readThrashSoft,
    readThrashHard: config.readThrashHard ?? DEFAULT_OPTIONS.readThrashHard,
    pingPongSoft: config.pingPongSoft ?? DEFAULT_OPTIONS.pingPongSoft,
    pingPongHard: config.pingPongHard ?? DEFAULT_OPTIONS.pingPongHard
  };

  let totalSavedTokens = 0;
  let totalRequests = 0;
  const sessionMemory = createSessionMemory();

  const server = http.createServer(async (req, res) => {
    let bodyBuf;
    try {
      bodyBuf = await readBody(req);
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Failed reading request body: ${err.message}` }));
      return;
    }

    if (isOptimizable(req.method, req.url) && bodyBuf.length > 0) {
      try {
        const parsed = JSON.parse(bodyBuf.toString("utf8"));
        const { data, stats } = optimizePayload(parsed, optConfig, sessionMemory);
        bodyBuf = Buffer.from(JSON.stringify(data), "utf8");
        totalRequests++;
        totalSavedTokens += stats.estSavedTokens;

        if (!quiet && (stats.savedChars > 0 || stats.loopAction !== "none")) {
          const parts = [];
          if (stats.prunedTools) parts.push(`pruned ${stats.prunedTools} old tool${stats.prunedTools > 1 ? "s" : ""}`);
          if (stats.foldedTools) parts.push(`folded ${stats.foldedTools}`);
          if (stats.truncatedTools) parts.push(`truncated ${stats.truncatedTools}`);
          if (stats.strippedReasoning) parts.push(`stripped ${stats.strippedReasoning} reasoning`);
          if (stats.strippedImages) parts.push(`stripped ${stats.strippedImages} image${stats.strippedImages > 1 ? "s" : ""}`);
          const kindLabel =
            stats.loopKind === "repeat_call"
              ? "repeat call"
              : stats.loopKind === "read_thrash"
                ? "read thrash"
                : stats.loopKind === "ping_pong"
                  ? "ping-pong cycle"
                  : "same error";
          if (stats.loopAction === "soft_pivot") parts.push(`LOOP-BREAKER soft pivot (${stats.loopStreak}x ${kindLabel})`);
          if (stats.loopAction === "hard_break") parts.push(`CIRCUIT-BREAKER tripped (${stats.loopStreak}x ${kindLabel} -> tools paused)`);
          console.log(
            `[llmdiet] #${totalRequests} saved ~${formatNum(stats.estSavedTokens)} tok (${parts.join(", ")}) | total: ~${formatNum(totalSavedTokens)} tok`
          );
        }
      } catch {
        // Non-JSON body: forward untouched
      }
    }

    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "content-length" || lower === "connection") continue;
      fwdHeaders[k] = v;
    }
    fwdHeaders["host"] = upstreamUrl.host;
    if (bodyBuf.length > 0) {
      fwdHeaders["content-length"] = String(bodyBuf.length);
    }

    const basePath = upstreamUrl.pathname === "/" ? "" : upstreamUrl.pathname.replace(/\/$/, "");
    const targetPath = `${basePath}${req.url || "/"}`;

    const upstreamReq = transport.request(
      {
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || (isHttps ? 443 : 80),
        path: targetPath,
        method: req.method,
        headers: fwdHeaders,
        timeout: config.timeoutMs ?? 600_000
      },
      (upstreamRes) => {
        const outHeaders = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          const lower = k.toLowerCase();
          if (lower === "connection" || lower === "keep-alive") continue;
          outHeaders[k] = v;
        }
        res.writeHead(upstreamRes.statusCode || 502, outHeaders);
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `Upstream error (${upstreamUrl.origin}): ${err.message}` }));
      } else {
        res.end();
      }
    });

    req.on("close", () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });

    if (bodyBuf.length > 0) upstreamReq.write(bodyBuf);
    upstreamReq.end();
  });

  return server;
}
