#!/usr/bin/env python3
"""
llmdiet - Zero-dependency Python standalone proxy for local LLMs.
Listens on http://127.0.0.1:8081/v1 -> forwards to upstream (HTTP or HTTPS).
"""

import argparse
import http.client
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

DIRECTIVES = {
    "off": "",
    "caveman": (
        "[LLMDIET PROTOCOL]\n"
        "- Output terse English: drop articles (a/an/the), filler, pleasantries, and hedging.\n"
        "- Keep exact technical terms, code, JSON, file paths, and numbers untouched.\n"
        "- When calling tools, emit ONLY the tool call with zero prose."
    ),
    "wenyan": (
        "[LLMDIET PROTOCOL]\n"
        "- Think internally in ultra-terse Classical Chinese (文言文) to minimize reasoning tokens.\n"
        "- Output terse English (Caveman Mode): drop articles (a/an/the), filler, pleasantries, hedging.\n"
        "- Keep exact technical terms, code, JSON, file paths, and numbers untouched.\n"
        "- When calling tools, emit ONLY the tool call with zero prose."
    ),
}


def optimize_payload(data: dict, keep_recent: int, max_chars: int, mode: str, strip_reasoning: bool):
    saved_chars = 0
    pruned = 0
    truncated = 0
    stripped = 0

    msgs = data.get("messages")
    if isinstance(msgs, list) and msgs:
        directive = DIRECTIVES.get(mode, "")
        if directive:
            if msgs[0].get("role") == "system":
                sys_txt = msgs[0].get("content", "")
                if isinstance(sys_txt, str) and "[LLMDIET PROTOCOL]" not in sys_txt:
                    msgs[0]["content"] = directive + "\n\n" + sys_txt
            else:
                msgs.insert(0, {"role": "system", "content": directive})

        tool_indices = [i for i, m in enumerate(msgs) if m.get("role") == "tool"]
        stale = (
            set(tool_indices[:-keep_recent])
            if keep_recent > 0 and len(tool_indices) > keep_recent
            else set()
        )

        for i, m in enumerate(msgs):
            if strip_reasoning and isinstance(m.get("reasoning_content"), str):
                saved_chars += len(m.pop("reasoning_content"))
                stripped += 1

            if m.get("role") == "tool" and isinstance(m.get("content"), str):
                txt = m["content"]
                if i in stale and len(txt) > 200:
                    out = f"[llmdiet pruned older tool output: {len(txt)} chars]"
                    saved_chars += max(0, len(txt) - len(out))
                    m["content"] = out
                    pruned += 1
                elif max_chars > 0 and len(txt) > max_chars:
                    half = max_chars // 2
                    out = (
                        txt[:half]
                        + f"\n...[llmdiet truncated {len(txt) - max_chars} chars]...\n"
                        + txt[-half:]
                    )
                    saved_chars += max(0, len(txt) - len(out))
                    m["content"] = out
                    truncated += 1

    return data, saved_chars, pruned, truncated, stripped


def make_handler(upstream_url, cfg):
    is_https = upstream_url.scheme == "https"
    host = upstream_url.hostname or "127.0.0.1"
    port = upstream_url.port or (443 if is_https else 80)
    base_path = "" if upstream_url.path in ("", "/") else upstream_url.path.rstrip("/")
    totals = {"req": 0, "tok": 0}

    class ProxyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _forward(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length > 0 else b""
            clean_path = self.path.split("?")[0]

            if self.command == "POST" and clean_path.endswith("/chat/completions") and body:
                try:
                    parsed = json.loads(body.decode("utf-8"))
                    parsed, saved, pruned, trunc, stripped = optimize_payload(
                        parsed, cfg.keep_recent_tools, cfg.max_tool_chars, cfg.mode, not cfg.no_strip_reasoning
                    )
                    body = json.dumps(parsed).encode("utf-8")
                    totals["req"] += 1
                    est = round(saved / 4)
                    totals["tok"] += est
                    if not cfg.quiet and saved > 0:
                        print(
                            f"[llmdiet] #{totals['req']} saved ~{est} tok "
                            f"(pruned={pruned}, trunc={trunc}, stripped={stripped}) | total: ~{totals['tok']} tok",
                            flush=True,
                        )
                except Exception:
                    pass

            conn_cls = http.client.HTTPSConnection if is_https else http.client.HTTPConnection
            conn = conn_cls(host, port, timeout=600)
            fwd_headers = {
                k: v for k, v in self.headers.items()
                if k.lower() not in ("host", "content-length", "connection")
            }
            fwd_headers["Host"] = upstream_url.netloc
            if body:
                fwd_headers["Content-Length"] = str(len(body))

            conn.request(self.command, base_path + self.path, body=body if body else None, headers=fwd_headers)
            resp = conn.getresponse()

            self.send_response(resp.status, resp.reason)
            is_sse = False
            for k, v in resp.getheaders():
                kl = k.lower()
                if kl == "content-type" and "text/event-stream" in v.lower():
                    is_sse = True
                if kl in ("connection", "keep-alive", "transfer-encoding"):
                    continue
                self.send_header(k, v)
            self.send_header("Connection", "close")
            self.end_headers()

            if is_sse:
                while True:
                    line = resp.readline()
                    if not line:
                        break
                    self.wfile.write(line)
                    self.wfile.flush()
            else:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            conn.close()

        def do_GET(self):
            self._forward()

        def do_POST(self):
            self._forward()

        def do_OPTIONS(self):
            self._forward()

        def log_message(self, fmt, *args):
            return

    return ProxyHandler


def main():
    ap = argparse.ArgumentParser(description="llmdiet - Local LLM context-pruning proxy")
    ap.add_argument("-l", "--listen", type=int, default=8081)
    ap.add_argument("-H", "--host", default="127.0.0.1")
    ap.add_argument("-u", "--upstream", default="http://127.0.0.1:8080")
    ap.add_argument("-k", "--keep-recent-tools", type=int, default=4)
    ap.add_argument("-m", "--max-tool-chars", type=int, default=3000)
    ap.add_argument("--mode", choices=list(DIRECTIVES.keys()), default="off")
    ap.add_argument("--no-strip-reasoning", action="store_true")
    ap.add_argument("-q", "--quiet", action="store_true")
    cfg = ap.parse_args()

    u = urlparse(cfg.upstream)
    srv = ThreadingHTTPServer((cfg.host, cfg.listen), make_handler(u, cfg))
    print(f"llmdiet (python) listening on http://{cfg.host}:{cfg.listen}/v1 -> {cfg.upstream}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
