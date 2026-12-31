# llmdiet

A zero-dependency proxy that keeps local coding agents from choking on their own tool outputs.

Local models with 16K or 32K context windows die fast when you wire them to an agent like OpenCode, Cline, Roo Code, or Aider. Six file reads and a stack trace later, you're sitting at 90% context and waiting a minute for every prefill. `llmdiet` sits between your agent and `llama-server`, Ollama, or LM Studio and trims dead weight out of every request before it hits your GPU.

Built from daily use running a 35B MoE model on an 8 GB RTX 4060 laptop. One continuous OpenCode debugging session ran for a full week inside a 32K window before first touching 72% context; after compaction and pruning, it dropped right back to 10.6K (32%) at a 99.2% KV cache hit rate. Paired with [Strata](https://github.com/Niko1221/Strata) on the same laptop, a 6-tool agentic turn dropped from 6,799 prompt tokens (7.21 s) to 2,033 tokens (4.61 s) at 40.2 tok/s decode.

![OpenCode running Qwen4-35B-A3B through Strata and llmdiet at 10.6K (32%) context and 99.2% KV cache hit rate](https://raw.githubusercontent.com/SUBSAHARXN/llmdiet/main/docs/opencode-1week-context.png)

## Quick start

Run it straight with `npx` (Node 18+, zero dependencies):

```bash
npx llmdiet --listen 8081 --upstream http://127.0.0.1:8080
```

Or install globally:

```bash
npm install -g llmdiet
llmdiet -l 8081 -u http://127.0.0.1:8080
```

No Node on that machine? There is a standalone Python 3 file in `python/llmdiet.py` with the same flags and no pip dependencies:

```bash
python python/llmdiet.py --listen 8081 --upstream http://127.0.0.1:8080
```

Point your client's OpenAI-compatible base URL at `http://127.0.0.1:8081/v1` instead of talking to the model server directly.

## What it does on each request

1. **Prunes stale tool outputs with fact-preserving smart stubs.** By default, only the last 4 tool responses stay in full. Older outputs shrink to a deterministic stub (`[llmdiet pruned older tool output: 4820 chars | key facts]: ...`) that keeps up to 360 chars of high-signal lines (file headers, errors, ports, config keys, `file:line` refs) while dropping repetitive log noise. In an 8-turn debugging benchmark on Qwen4-35B-A3B, smart stubs lifted early-fact recall from 0/3 to 3/3 for only +336 peak tokens.
2. **Optional context-budget threshold (`-p, --prune-above-tokens`).** Set `-p 10000` to skip stale-tool pruning while a session is still small (keeping ~80%+ KV cache hit and faster short turns), then automatically engage batch pruning once the raw prompt crosses the threshold.
3. **Truncates huge single tool dumps.** Outputs over 3,000 chars get sliced to head + tail so you keep the command header and the actual error at the bottom without burning 10K tokens on build noise.
4. **Strips old `reasoning_content`.** Past chain-of-thought blocks don't need to be fed back into every future turn.
5. **Error-signature doom-loop breaker.** Normalizes tool errors (stripping line numbers, UUIDs, and script numbers so `debug_live21.py` and `debug_live23.py` match). Different errors reset the counter so normal debugging is never interrupted. Hit the exact same error 3 times in a row and `llmdiet` injects a pivot prompt; hit it 6 times in a row and it pauses tool calls (`tool_choice: "none"`) so the agent stops spinning and reports what's blocking it.
6. **Optional output compression (`--mode`).** Off by default so it never messes with models that don't like prompt tweaks. Turn on `--mode caveman` for terse English replies, or `--mode wenyan` for Qwen/DeepSeek models that save reasoning tokens by thinking in Classical Chinese internally.

Works with `/v1/chat/completions`, `/v1/responses`, SSE streaming, and both HTTP and HTTPS upstreams. Cancelling a generation in your client aborts the upstream request so your GPU stops immediately.

## CLI options

| Flag | Default | Description |
|---|---|---|
| `-l, --listen <port>` | `8081` | Local proxy port |
| `-H, --host <addr>` | `127.0.0.1` | Bind address |
| `-u, --upstream <url>` | `http://127.0.0.1:8080` | Upstream LLM server (`http://` or `https://`) |
| `-k, --keep-recent-tools <n>` | `4` | Keep last N tool results intact (`0` disables pruning) |
| `-b, --prune-batch <n>` | `4` | Prune old tools in batches of N so 3 of 4 turns keep 99% KV cache |
| `-m, --max-tool-chars <n>` | `3000` | Head+tail cap per tool output (`0` disables truncation) |
| `-p, --prune-above-tokens <n>` | `0` | Defer stale-tool pruning until est. prompt >= N tokens (`0` = always) |
| `--stub-max-chars <n>` | `360` | Max key-fact chars preserved inside pruned tool stubs |
| `--no-smart-stubs` | off | Use bare pruned stubs without key-fact extraction |
| `--mode <off\|caveman\|wenyan>` | `off` | Optional prompt compression directive |
| `--no-strip-reasoning` | off | Keep historical `reasoning_content` fields |
| `--strip-images` | off | Replace `image_url` blocks with text stub (for `--vision off` servers) |
| `--no-loop-breaker` | off | Disable error-signature doom-loop breaker |
| `--loop-soft <n>` | `3` | Consecutive identical errors before pivot nudge |
| `--loop-hard <n>` | `6` | Consecutive identical errors before pausing tools |
| `-q, --quiet` | off | Hide per-request token savings logs |

## OpenCode config example

In `~/.config/opencode/opencode.json`:

```json
{
  "provider": {
    "local": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Local via llmdiet",
      "options": {
        "baseURL": "http://127.0.0.1:8081/v1",
        "apiKey": "local"
      },
      "models": {
        "local-model": {
          "name": "Local Model",
          "limit": { "context": 32768, "output": 4096 }
        }
      }
    }
  }
}
```

For Ollama, run `npx llmdiet -u http://127.0.0.1:11434`. For LM Studio, use `-u http://127.0.0.1:1234`.

## Tradeoffs to know

Pruning an old tool result invalidates the KV cache from that message onward on the turn it gets pruned, so you'll see cache hit rate dip briefly (say from 90% to 60%) before climbing back up. And if an agent needs an exact line from a file it read six tool calls ago, it will re-read that file. On a 16K-32K local window, that's a good trade; on a 200K+ cloud API, you probably don't need this tool.

## Credits

Originally inspired by the token-reduction ideas in [`token-savior`](https://github.com/Mibayy/token-savior), then rebuilt from scratch as a standalone HTTP proxy and tuned over months of local agent sessions.

## License

MIT
