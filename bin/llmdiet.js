#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createProxyServer } from "../src/proxy.js";
import { DIRECTIVES } from "../src/optimizer.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const HELP = `llmdiet v${pkg.version} - Local LLM context-pruning proxy (zero dependencies)

Usage:
  llmdiet [options]

Options:
  -l, --listen <port>            Port to listen on (default: 8081)
  -H, --host <addr>              Bind address (default: 127.0.0.1)
  -u, --upstream <url>           Upstream LLM server URL (default: http://127.0.0.1:8080)
  -k, --keep-recent-tools <n>    Keep last N tool outputs in full; 0 disables pruning (default: 4)
  -b, --prune-batch <n>          Prune old tools in chunks of N to preserve KV cache (default: 4)
  -m, --max-tool-chars <n>       Truncate single tool output over N chars; 0 disables (default: 3000)
  -p, --prune-above-tokens <n>   Defer stale-tool pruning until est. prompt >= N tokens; 0 = always (default: 0)
      --stub-max-chars <n>       Max key-fact chars kept inside pruned tool stubs (default: 360)
      --no-smart-stubs           Use bare pruned stubs without key-fact extraction
      --no-fold-logs             Disable in-place ANSI/progress/repetitive-line folding on tool outputs
      --mode <off|caveman|wenyan> Optional system prompt compression mode (default: off)
      --no-strip-reasoning       Keep historical reasoning_content fields
      --strip-images             Replace image_url blocks with text stub (for --vision off servers)
      --no-loop-breaker          Disable error-signature doom-loop circuit breaker
      --loop-soft <n>            Consecutive identical errors before pivot nudge (default: 3)
      --loop-hard <n>            Consecutive identical errors before pausing tools (default: 6)
  -q, --quiet                    Suppress per-request savings logs
  -v, --version                  Show version
  -h, --help                     Show this help

Examples:
  npx llmdiet --listen 8081 --upstream http://127.0.0.1:8080
  npx llmdiet -u http://127.0.0.1:11434 --mode caveman -k 4 -m 3000
`;

function parseArgs(argv) {
  const cfg = {
    listen: 8081,
    host: "127.0.0.1",
    upstream: "http://127.0.0.1:8080",
    keepRecentTools: 4,
    pruneBatch: 4,
    maxToolChars: 3000,
    pruneAboveTokens: 0,
    foldLogs: true,
    smartStubs: true,
    stubMaxChars: 360,
    mode: "off",
    stripReasoning: true,
    stripImages: false,
    loopBreaker: true,
    loopSoft: 3,
    loopHard: 6,
    quiet: false
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        console.error(`Missing value for ${a}`);
        process.exit(1);
      }
      return argv[++i];
    };

    switch (a) {
      case "-h":
      case "--help":
        console.log(HELP);
        process.exit(0);
      case "-v":
      case "--version":
        console.log(pkg.version);
        process.exit(0);
      case "-l":
      case "--listen":
        cfg.listen = Number(next());
        break;
      case "-H":
      case "--host":
        cfg.host = next();
        break;
      case "-u":
      case "--upstream":
        cfg.upstream = next();
        break;
      case "-k":
      case "--keep-recent-tools":
        cfg.keepRecentTools = Number(next());
        break;
      case "-b":
      case "--prune-batch":
        cfg.pruneBatch = Number(next());
        break;
      case "-m":
      case "--max-tool-chars":
        cfg.maxToolChars = Number(next());
        break;
      case "-p":
      case "--prune-above-tokens":
        cfg.pruneAboveTokens = Number(next());
        break;
      case "--stub-max-chars":
        cfg.stubMaxChars = Number(next());
        break;
      case "--no-smart-stubs":
        cfg.smartStubs = false;
        break;
      case "--no-fold-logs":
        cfg.foldLogs = false;
        break;
      case "--mode": {
        const val = next();
        if (!(val in DIRECTIVES)) {
          console.error(`Invalid --mode "${val}". Choose: ${Object.keys(DIRECTIVES).join(", ")}`);
          process.exit(1);
        }
        cfg.mode = val;
        break;
      }
      case "--no-strip-reasoning":
        cfg.stripReasoning = false;
        break;
      case "--strip-images":
        cfg.stripImages = true;
        break;
      case "--no-loop-breaker":
        cfg.loopBreaker = false;
        break;
      case "--loop-soft":
        cfg.loopSoft = Number(next());
        break;
      case "--loop-hard":
        cfg.loopHard = Number(next());
        break;
      case "-q":
      case "--quiet":
        cfg.quiet = true;
        break;
      default:
        console.error(`Unknown option: ${a}\nRun "llmdiet --help" for usage.`);
        process.exit(1);
    }
  }
  return cfg;
}

const cfg = parseArgs(process.argv.slice(2));
const server = createProxyServer(cfg);

server.listen(cfg.listen, cfg.host, () => {
  console.log(
    `llmdiet v${pkg.version} listening on http://${cfg.host}:${cfg.listen}/v1 -> ${cfg.upstream}`
  );
  console.log(
    `  keep-recent-tools=${cfg.keepRecentTools} (batch=${cfg.pruneBatch}${cfg.pruneAboveTokens ? `, above=${cfg.pruneAboveTokens}tok` : ""}) | fold-logs=${cfg.foldLogs ? "on" : "off"} | smart-stubs=${cfg.smartStubs ? cfg.stubMaxChars : "off"} | max-tool-chars=${cfg.maxToolChars} | mode=${cfg.mode} | strip-reasoning=${cfg.stripReasoning} | loop-breaker=${cfg.loopBreaker ? `${cfg.loopSoft}/${cfg.loopHard}` : "off"}`
  );
});

function shutdown() {
  if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
