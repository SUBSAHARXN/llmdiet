import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { optimizePayload } from "../src/optimizer.js";
import { createProxyServer } from "../src/proxy.js";

test("prunes stale tool outputs beyond keepRecentTools and keeps newest intact", () => {
  const payload = {
    messages: [
      { role: "system", content: "You are a coding assistant." },
      { role: "tool", content: "A".repeat(600) },
      { role: "tool", content: "B".repeat(600) },
      { role: "tool", content: "C".repeat(600) },
      { role: "tool", content: "D".repeat(600) },
      { role: "tool", content: "E".repeat(600) }
    ]
  };

  const { data, stats } = optimizePayload(payload, { keepRecentTools: 4, maxToolChars: 3000 });
  assert.match(data.messages[1].content, /^\[llmdiet pruned older tool output: 600 chars\]$/);
  assert.equal(data.messages[2].content, "B".repeat(600));
  assert.equal(data.messages[5].content, "E".repeat(600));
  assert.equal(stats.prunedTools, 1);
  assert.ok(stats.estSavedTokens > 100);
});

test("truncates oversized recent tool output keeping head and tail", () => {
  const big = "HEAD_" + "x".repeat(5000) + "_TAIL";
  const payload = {
    messages: [{ role: "tool", content: big }]
  };

  const { data, stats } = optimizePayload(payload, { keepRecentTools: 4, maxToolChars: 1000 });
  assert.ok(data.messages[0].content.startsWith("HEAD_"));
  assert.ok(data.messages[0].content.endsWith("_TAIL"));
  assert.match(data.messages[0].content, /llmdiet truncated/);
  assert.equal(stats.truncatedTools, 1);
});

test("strips historical reasoning_content and injects directive once when enabled", () => {
  const payload = {
    messages: [
      { role: "system", content: "Base prompt." },
      { role: "assistant", content: "Done.", reasoning_content: "long hidden thought ".repeat(50) }
    ]
  };

  const { data, stats } = optimizePayload(payload, { mode: "caveman" });
  assert.equal("reasoning_content" in data.messages[1], false);
  assert.equal(stats.strippedReasoning, 1);
  assert.match(data.messages[0].content, /\[LLMDIET PROTOCOL\]/);

  // Idempotent on second pass
  const once = data.messages[0].content;
  optimizePayload(data, { mode: "caveman" });
  assert.equal(data.messages[0].content, once);
});

test("supports /v1/responses input array pruning", () => {
  const payload = {
    input: [
      { type: "function_call_output", output: "1".repeat(500) },
      { type: "function_call_output", output: "2".repeat(500) },
      { type: "function_call_output", output: "3".repeat(500) }
    ]
  };

  const { data, stats } = optimizePayload(payload, { keepRecentTools: 2 });
  assert.match(data.input[0].output, /llmdiet pruned/);
  assert.equal(data.input[1].output, "2".repeat(500));
  assert.equal(stats.prunedTools, 1);
});

test("proxy forwards optimized payload and streams SSE response end-to-end", async () => {
  let seenBody = null;
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seenBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const upPort = mockUpstream.address().port;

  const proxy = createProxyServer({
    upstream: `http://127.0.0.1:${upPort}`,
    keepRecentTools: 1,
    maxToolChars: 3000,
    quiet: true
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const pxPort = proxy.address().port;

  const resp = await fetch(`http://127.0.0.1:${pxPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "local",
      stream: true,
      messages: [
        { role: "tool", content: "OLD".repeat(200) },
        { role: "tool", content: "NEW".repeat(200) }
      ]
    })
  });

  const text = await resp.text();
  assert.equal(resp.status, 200);
  assert.match(text, /"content":"ok"/);
  assert.match(seenBody.messages[0].content, /llmdiet pruned/);
  assert.equal(seenBody.messages[1].content, "NEW".repeat(200));

  await new Promise((r) => proxy.close(r));
  await new Promise((r) => mockUpstream.close(r));
});
