import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { optimizePayload, detectErrorLoop, createSessionMemory, extractErrorSignature, extractKeyFacts, foldToolOutput } from "../src/optimizer.js";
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

  const { data, stats } = optimizePayload(payload, { keepRecentTools: 4, pruneBatch: 1, maxToolChars: 3000 });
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

  const { data, stats } = optimizePayload(payload, { keepRecentTools: 2, pruneBatch: 1 });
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
    pruneBatch: 1,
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

test("loop breaker does NOT trigger on real debugging progress (different errors)", () => {
  const payload = {
    tools: [{ type: "function", function: { name: "bash" } }],
    messages: [
      { role: "tool", content: "ImportError: No module named foo" },
      { role: "tool", content: "TypeError: expected int, got str at line 14" },
      { role: "tool", content: "AssertionError: expected 42 got 41" }
    ]
  };
  const { data, stats } = optimizePayload(payload);
  assert.equal(stats.loopAction, "none");
  assert.equal(stats.loopStreak, 1);
  assert.equal(data.tool_choice, undefined);
});

test("loop breaker resets streak when a tool succeeds between errors", () => {
  const { streak } = detectErrorLoop([
    "Error: connection refused on port 8080",
    "Error: connection refused on port 8081",
    "Server listening OK",
    "Error: connection refused on port 8082"
  ]);
  assert.equal(streak, 1);
});

test("loop breaker triggers soft pivot at 3x identical normalized errors (even with renamed scripts)", () => {
  const payload = {
    tools: [{ type: "function", function: { name: "bash" } }],
    messages: [
      { role: "user", content: "Fix the query." },
      { role: "tool", content: 'debug_live21.py line 16: Error: Unknown type "Url"' },
      { role: "tool", content: 'debug_live22.py line 24: Error: Unknown type "Url"' },
      { role: "tool", content: 'debug_live23.py line 31: Error: Unknown type "Url"' }
    ]
  };
  const { data, stats } = optimizePayload(payload, { loopSoft: 3, loopHard: 6 });
  assert.equal(stats.loopAction, "soft_pivot");
  assert.equal(stats.loopStreak, 3);
  assert.equal(data.tool_choice, undefined); // tools stay enabled on soft pivot
  assert.match(data.messages[3].content, /\[LLMDIET LOOP-BREAKER\]/);
});

test("loop breaker trips hard circuit breaker at 6x identical errors and pauses tools", () => {
  const msgs = [{ role: "user", content: "Fix it." }];
  for (let i = 1; i <= 6; i++) {
    msgs.push({ role: "tool", content: `debug_live${i}.py line ${i * 3}: Error: Unknown type "Url"` });
  }
  const payload = {
    tools: [{ type: "function", function: { name: "bash" } }],
    messages: msgs
  };
  const { data, stats } = optimizePayload(payload, { loopSoft: 3, loopHard: 6 });
  assert.equal(stats.loopAction, "hard_break");
  assert.equal(stats.loopStreak, 6);
  assert.equal(data.tool_choice, "none");
  assert.match(data.messages[data.messages.length - 1].content, /\[LLMDIET CIRCUIT-BREAKER\]/);
});

test("batch pruning preserves KV cache prefix across 3 of 4 turns", () => {
  const makeTools = (n) =>
    Array.from({ length: n }, (_, i) => ({ role: "tool", content: `TOOL_${i}_` + "x".repeat(400) }));

  // With keepRecent=4, pruneBatch=4: N=8,9,10,11 all prune exact same first 4 tools -> stable prefix!
  const r8 = optimizePayload({ messages: makeTools(8) }, { keepRecentTools: 4, pruneBatch: 4 });
  const r9 = optimizePayload({ messages: makeTools(9) }, { keepRecentTools: 4, pruneBatch: 4 });
  const r10 = optimizePayload({ messages: makeTools(10) }, { keepRecentTools: 4, pruneBatch: 4 });
  const r11 = optimizePayload({ messages: makeTools(11) }, { keepRecentTools: 4, pruneBatch: 4 });
  const r12 = optimizePayload({ messages: makeTools(12) }, { keepRecentTools: 4, pruneBatch: 4 });

  assert.equal(r8.stats.prunedTools, 4);
  assert.equal(r9.stats.prunedTools, 4);
  assert.equal(r10.stats.prunedTools, 4);
  assert.equal(r11.stats.prunedTools, 4);
  assert.equal(r12.stats.prunedTools, 8);
  // Exact prefix of first 8 messages stays bit-for-bit identical across turns 8..11
  assert.deepEqual(r9.data.messages.slice(0, 8), r8.data.messages.slice(0, 8));
  assert.deepEqual(r11.data.messages.slice(0, 8), r8.data.messages.slice(0, 8));
});

test("repeat-call breaker catches silent identical tool spam even when calls succeed", () => {
  const msgs = [{ role: "user", content: "Create checkpoint." }];
  for (let i = 1; i <= 6; i++) {
    msgs.push({
      role: "assistant",
      content: "",
      tool_calls: [{ id: `tc_${i}`, type: "function", function: { name: "session.create", arguments: '{"title":"Draft checkpoint"}' } }]
    });
    msgs.push({ role: "tool", tool_call_id: `tc_${i}`, content: `Created session ses_abc12345${i} ok` });
  }
  const payload = { tools: [{ type: "function", function: { name: "session.create" } }], messages: msgs };
  const { data, stats } = optimizePayload(payload, { loopSoft: 3, loopHard: 6 });
  assert.equal(stats.loopAction, "hard_break");
  assert.equal(stats.loopKind, "repeat_call");
  assert.equal(data.tool_choice, "none");
});

test("repeat-call breaker ignores legitimate repeated tool calls with different args or changing outputs", () => {
  const msgs = [
    { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "read", arguments: '{"path":"a.js"}' } }] },
    { role: "tool", tool_call_id: "1", content: "file a" },
    { role: "assistant", content: "", tool_calls: [{ id: "2", function: { name: "read", arguments: '{"path":"b.js"}' } }] },
    { role: "tool", tool_call_id: "2", content: "file b" },
    { role: "assistant", content: "", tool_calls: [{ id: "3", function: { name: "read", arguments: '{"path":"c.js"}' } }] },
    { role: "tool", tool_call_id: "3", content: "file c" }
  ];
  const { data, stats } = optimizePayload({ tools: [{ type: "function", function: { name: "read" } }], messages: msgs });
  assert.equal(stats.loopAction, "none");
  assert.equal(data.tool_choice, undefined);
});

test("stripImages replaces image_url parts with text stub for vision-off servers", () => {
  const payload = {
    messages: [
      {
        role: "tool",
        content: [
          { type: "text", text: "Screenshot captured:" },
          { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(2000) } }
        ]
      }
    ]
  };
  const { data, stats } = optimizePayload(payload, { stripImages: true });
  assert.equal(stats.strippedImages, 1);
  assert.equal(data.messages[0].content[1].type, "text");
  assert.match(data.messages[0].content[1].text, /image omitted/);
});

test("read-thrash breaker allows non-overlapping pagination through a large file", () => {
  const msgs = [{ role: "user", content: "Inspect big.py" }];
  const slices = [
    { offset: 1, limit: 100 },
    { offset: 101, limit: 100 },
    { offset: 201, limit: 100 },
    { offset: 301, limit: 100 },
    { offset: 401, limit: 100 }
  ];
  slices.forEach((s, idx) => {
    msgs.push({
      role: "assistant",
      content: "",
      tool_calls: [{ id: `r_${idx}`, function: { name: "read", arguments: JSON.stringify({ filePath: "big.py", ...s }) } }]
    });
    msgs.push({ role: "tool", tool_call_id: `r_${idx}`, content: `lines ${s.offset}-${s.offset + s.limit}` });
  });
  const { data, stats } = optimizePayload({ tools: [{ type: "function", function: { name: "read" } }], messages: msgs });
  assert.equal(stats.loopAction, "none");
  assert.equal(data.tool_choice, undefined);
});

test("read-thrash breaker resets after an edit or execute call", () => {
  const msgs = [{ role: "user", content: "Fix bug" }];
  const push = (id, name, args, out) => {
    msgs.push({ role: "assistant", content: "", tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] });
    msgs.push({ role: "tool", tool_call_id: id, content: out });
  };
  push("1", "read", { filePath: "a.py" }, "v1");
  push("2", "read", { filePath: "a.py", offset: 10, limit: 50 }, "v1 slice");
  push("3", "read", { filePath: "a.py", offset: 20, limit: 40 }, "v1 slice2");
  push("4", "edit", { filePath: "a.py" }, "edited ok");
  push("5", "read", { filePath: "a.py", offset: 10, limit: 50 }, "v2 slice");
  push("6", "read", { filePath: "a.py", offset: 20, limit: 40 }, "v2 slice2");

  const { data, stats } = optimizePayload({ tools: [{ type: "function", function: { name: "read" } }], messages: msgs });
  assert.equal(stats.loopAction, "none");
  assert.equal(data.tool_choice, undefined);
});

test("read-thrash breaker nudges at 4x overlapping re-reads and hard-breaks at 8x", () => {
  const makeThrash = (count) => {
    const msgs = [{ role: "user", content: "Debug" }];
    // First full read of two files, then overlapping re-reads alternating between them
    const calls = [
      ["read", { filePath: "a.py" }],
      ["read", { filePath: "b.py" }]
    ];
    for (let i = 0; i < count; i++) {
      const f = i % 2 === 0 ? "a.py" : "b.py";
      calls.push(["read", { filePath: f, offset: 10 + i * 3, limit: 60 }]);
    }
    calls.forEach(([name, args], idx) => {
      msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `t_${idx}`, function: { name, arguments: JSON.stringify(args) } }] });
      msgs.push({ role: "tool", tool_call_id: `t_${idx}`, content: `content_${idx}` });
    });
    return { tools: [{ type: "function", function: { name: "read" } }], messages: msgs };
  };

  const soft = optimizePayload(makeThrash(4));
  assert.equal(soft.stats.loopAction, "soft_pivot");
  assert.equal(soft.stats.loopKind, "read_thrash");
  assert.equal(soft.data.tool_choice, undefined);
  assert.match(soft.data.messages[soft.data.messages.length - 1].content, /\[LLMDIET LOOP-BREAKER\]/);

  const hard = optimizePayload(makeThrash(8));
  assert.equal(hard.stats.loopAction, "hard_break");
  assert.equal(hard.stats.loopKind, "read_thrash");
  assert.equal(hard.data.tool_choice, "none");
  assert.match(hard.data.messages[hard.data.messages.length - 1].content, /\[LLMDIET CIRCUIT-BREAKER\]/);
});

test("ping-pong breaker catches alternating A->B->A->B cycles (soft at 3x, hard at 5x)", () => {
  const makePingPong = (cycles) => {
    const msgs = [{ role: "user", content: "Fix tests" }];
    for (let i = 0; i < cycles; i++) {
      msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `a_${i}`, function: { name: "bash", arguments: '{"cmd":"pytest test_a.py"}' } }] });
      msgs.push({ role: "tool", tool_call_id: `a_${i}`, content: "test_a output alpha" });
      msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `b_${i}`, function: { name: "bash", arguments: '{"cmd":"pytest test_b.py"}' } }] });
      msgs.push({ role: "tool", tool_call_id: `b_${i}`, content: "test_b output beta" });
    }
    return { tools: [{ type: "function", function: { name: "bash" } }], messages: msgs };
  };

  const soft = optimizePayload(makePingPong(3));
  assert.equal(soft.stats.loopAction, "soft_pivot");
  assert.equal(soft.stats.loopKind, "ping_pong");
  assert.equal(soft.data.tool_choice, undefined);

  const hard = optimizePayload(makePingPong(5));
  assert.equal(hard.stats.loopAction, "hard_break");
  assert.equal(hard.stats.loopKind, "ping_pong");
  assert.equal(hard.data.tool_choice, "none");
  assert.match(hard.data.messages[hard.data.messages.length - 1].content, /ping-pong loop/);
});

test("cross-compaction sessionMemory catches read-thrash even after client wipes history", () => {
  const mem = createSessionMemory();
  // Batch 1 before compaction: full read + 2 overlapping re-reads
  const req1 = {
    tools: [{ type: "function", function: { name: "read" } }],
    messages: [
      { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "read", arguments: '{"filePath":"app.py"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "full" },
      { role: "assistant", content: "", tool_calls: [{ id: "c2", function: { name: "read", arguments: '{"filePath":"app.py","offset":10,"limit":50}' } }] },
      { role: "tool", tool_call_id: "c2", content: "slice1" },
      { role: "assistant", content: "", tool_calls: [{ id: "c3", function: { name: "read", arguments: '{"filePath":"app.py","offset":20,"limit":50}' } }] },
      { role: "tool", tool_call_id: "c3", content: "slice2" }
    ]
  };
  const r1 = optimizePayload(req1, {}, mem);
  assert.equal(r1.stats.loopAction, "none");

  // Client compacts! History is wiped, only 2 new overlapping reads remain in req2
  const req2 = {
    tools: [{ type: "function", function: { name: "read" } }],
    messages: [
      { role: "user", content: "Compacted summary..." },
      { role: "assistant", content: "", tool_calls: [{ id: "c4", function: { name: "read", arguments: '{"filePath":"app.py","offset":15,"limit":60}' } }] },
      { role: "tool", tool_call_id: "c4", content: "slice3" },
      { role: "assistant", content: "", tool_calls: [{ id: "c5", function: { name: "read", arguments: '{"filePath":"app.py","offset":25,"limit":40}' } }] },
      { role: "tool", tool_call_id: "c5", content: "slice4" }
    ]
  };
  const r2 = optimizePayload(req2, {}, mem);
  assert.equal(r2.stats.loopAction, "soft_pivot");
  assert.equal(r2.stats.loopKind, "read_thrash");
  assert.equal(r2.stats.loopStreak, 4);

  // An edit resets cross-compaction memory
  const req3 = {
    tools: [{ type: "function", function: { name: "edit" } }],
    messages: [
      { role: "assistant", content: "", tool_calls: [{ id: "c6", function: { name: "edit", arguments: '{"filePath":"app.py"}' } }] },
      { role: "tool", tool_call_id: "c6", content: "ok" }
    ]
  };
  const r3 = optimizePayload(req3, {}, mem);
  assert.equal(r3.stats.loopAction, "none");
  assert.equal(mem.redundantReads, 0);
});

test("circuit-breaker unlocks immediately when user replies (no permanent tool_choice=none deadlock)", () => {
  const mem = createSessionMemory();
  const msgs = [{ role: "user", content: "Inspect main.c" }];
  // Trigger hard read-thrash (1 initial + 8 overlapping re-reads)
  for (let i = 0; i < 9; i++) {
    msgs.push({
      role: "assistant",
      content: "",
      tool_calls: [{ id: `rt_${i}`, function: { name: "read", arguments: JSON.stringify({ filePath: "main.c", offset: 1 + i, limit: 50 }) } }]
    });
    msgs.push({ role: "tool", tool_call_id: `rt_${i}`, content: `chunk_${i}` });
  }

  const tripped = optimizePayload({
    tools: [{ type: "function", function: { name: "edit" } }],
    messages: structuredClone(msgs)
  }, {}, mem);
  assert.equal(tripped.stats.loopAction, "hard_break");
  assert.equal(tripped.data.tool_choice, "none");

  // Model outputs summary, then user replies telling it to proceed
  const nextMsgs = [
    ...structuredClone(msgs),
    { role: "assistant", content: "Summary of what I found..." },
    { role: "user", content: "Go ahead and edit main.c now." }
  ];
  const unlocked = optimizePayload({
    tools: [{ type: "function", function: { name: "edit" } }],
    messages: nextMsgs
  }, {}, mem);
  assert.equal(unlocked.stats.loopAction, "none");
  assert.notEqual(unlocked.data.tool_choice, "none");
  assert.equal(mem.redundantReads, 0);

  // Even after 1 normal read in the new turn, old pre-reply reads must NOT re-trip breaker
  const afterOneRead = [
    ...nextMsgs,
    { role: "assistant", content: "", tool_calls: [{ id: "new_1", function: { name: "read", arguments: JSON.stringify({ filePath: "main.c", offset: 1, limit: 50 }) } }] },
    { role: "tool", tool_call_id: "new_1", content: "fresh_read" }
  ];
  const stillUnlocked = optimizePayload({
    tools: [{ type: "function", function: { name: "edit" } }],
    messages: afterOneRead
  }, {}, mem);
  assert.equal(stillUnlocked.stats.loopAction, "none");
  assert.notEqual(stillUnlocked.data.tool_choice, "none");
});

test("smartStubs preserves high-signal errors/ports/configs while pruning routine log noise", () => {
  const noisyLog = [
    "=== C:\\Work\\api\\logs\\server.log ===",
    ...Array.from({ length: 45 }, (_, i) => `2026-12-31T16:00:${String(i).padStart(2, "0")}Z INFO worker-1 handled GET /api/v1/items?page=${i} 200 14ms`),
    "2026-12-31T16:41:02Z ERROR db.pool connect failed: ERR_POOL_EXHAUSTED on 127.0.0.1:5439 (waiting=48, active=4)",
    "2026-12-31T16:41:04Z WARN proxy upstream timeout 502 Bad Gateway"
  ].join("\n");

  const noisyDb = [
    "// C:\\Work\\api\\src\\db.ts",
    ...Array.from({ length: 40 }, (_, i) => `// comment filler line ${i} padding text for file`),
    "export const pool = new Pool({ host: '127.0.0.1', port: 5439, max: 4 });",
    "export async function query(sql: string) { return pool.connect(); } // BUG: missing client.release()"
  ].join("\n");

  const payload = {
    messages: [
      { role: "system", content: "You are a coding agent." },
      { role: "tool", content: noisyLog },
      { role: "tool", content: noisyDb },
      { role: "tool", content: "recent_1" },
      { role: "tool", content: "recent_2" }
    ]
  };

  const { data, stats } = optimizePayload(payload, { keepRecentTools: 2, pruneBatch: 2 });
  assert.equal(stats.prunedTools, 2);

  const s1 = data.messages[1].content;
  const s2 = data.messages[2].content;
  assert.ok(s1.startsWith("[llmdiet pruned older tool output:"));
  assert.match(s1, /ERR_POOL_EXHAUSTED/);
  assert.match(s1, /127\.0\.0\.1:5439/);
  assert.doesNotMatch(s1, /GET \/api\/v1\/items/);
  assert.ok(s1.length < noisyLog.length * 0.25, `expected >75% reduction, got ${s1.length}/${noisyLog.length}`);

  assert.match(s2, /port: 5439/);
  assert.match(s2, /max: 4/);
  assert.match(s2, /BUG: missing client\.release/);

  // Pruned smart stubs MUST NOT trigger error loop breaker
  assert.equal(extractErrorSignature(s1), null);
  assert.equal(extractErrorSignature(s2), null);

  // Deterministic across repeated calls (KV-cache prefix stability)
  const again = extractKeyFacts(noisyLog, 360);
  assert.equal(again, extractKeyFacts(noisyLog, 360));
});

test("smartStubs=false uses bare stub without key facts", () => {
  const noisyLog = [
    "=== server.log ===",
    "x".repeat(400),
    "ERROR ERR_POOL_EXHAUSTED on 127.0.0.1:5439"
  ].join("\n");
  const { data } = optimizePayload(
    { messages: [{ role: "tool", content: noisyLog }, { role: "tool", content: "new" }] },
    { keepRecentTools: 1, pruneBatch: 1, smartStubs: false }
  );
  assert.match(data.messages[0].content, /^\[llmdiet pruned older tool output: \d+ chars\]$/);
});

test("pruneAboveTokens defers stale pruning below threshold and fires monotonically above it", () => {
  const makeTools = (count, size) => ({
    messages: [
      { role: "system", content: "Agent." },
      ...Array.from({ length: count }, (_, i) => ({
        role: "tool",
        content: `=== file_${i}.log ===\n${"INFO ok 200 10ms\n".repeat(size)}\nERROR E_FAIL_${i} on 127.0.0.1:543${i}`
      }))
    ]
  });

  // Below 5000 tokens (~20000 chars): 6 tools (~4000 chars = ~1000 tok) -> deferred!
  const small = optimizePayload(makeTools(6, 30), { keepRecentTools: 2, pruneBatch: 2, pruneAboveTokens: 5000 });
  assert.equal(small.stats.prunedTools, 0);
  assert.equal(small.stats.pruningDeferred, true);
  assert.ok(small.stats.estInputTokens < 5000);

  // Above 2000 tokens (~16000 chars = ~4000 tok) -> prunes batch of 4 with smart stubs!
  const big = optimizePayload(makeTools(6, 150), { keepRecentTools: 2, pruneBatch: 4, pruneAboveTokens: 2000 });
  assert.equal(big.stats.prunedTools, 4);
  assert.equal(big.stats.pruningDeferred, false);
  assert.match(big.data.messages[1].content, /E_FAIL_0/);
  assert.doesNotMatch(big.data.messages[5].content, /llmdiet pruned/);
});

test("smartStubs and pruneAboveTokens also apply to /v1/responses input array", () => {
  const bigOut = `=== worker.ts ===\n${"line padding text\n".repeat(40)}\nexport const port = 5439; // BUG: leak`;
  const r1 = optimizePayload(
    {
      input: [
        { type: "function_call_output", output: bigOut },
        { type: "function_call_output", output: "recent" }
      ]
    },
    { keepRecentTools: 1, pruneBatch: 1, pruneAboveTokens: 10000 }
  );
  assert.equal(r1.stats.prunedTools, 0);
  assert.equal(r1.stats.pruningDeferred, true);

  const r2 = optimizePayload(
    {
      input: [
        { type: "function_call_output", output: bigOut },
        { type: "function_call_output", output: "recent" }
      ]
    },
    { keepRecentTools: 1, pruneBatch: 1, pruneAboveTokens: 0 }
  );
  assert.equal(r2.stats.prunedTools, 1);
  assert.match(r2.data.input[0].output, /port = 5439/);
});

test("foldToolOutput collapses repetitive log runs, ANSI codes, and CR progress bars while keeping errors and code intact", () => {
  const noisy = [
    "\x1b[32m=== server.log ===\x1b[0m",
    "Downloading 10%\rDownloading 50%\rDownloading 100%",
    ...Array.from({ length: 40 }, (_, i) => `2026-12-31T16:00:${String(i).padStart(2, "0")}Z INFO worker-${i % 4} handled GET /api/v1/items?page=${i} 200 14ms`),
    "2026-12-31T16:41:02Z ERROR db.pool connect failed: ERR_POOL_EXHAUSTED on 127.0.0.1:5439"
  ].join("\n");

  const r = foldToolOutput(noisy);
  assert.equal(r.folded, true);
  assert.ok(r.text.length < noisy.length * 0.25, `expected >75% fold reduction, got ${r.text.length}/${noisy.length}`);
  assert.doesNotMatch(r.text, /\x1b\[/);
  assert.doesNotMatch(r.text, /Downloading 10%/);
  assert.match(r.text, /Downloading 100%/);
  assert.match(r.text, /llmdiet folded 38 similar lines/);
  assert.match(r.text, /ERR_POOL_EXHAUSTED on 127\.0\.0\.1:5439/);

  // Unique source code lines must NOT be folded
  const code = [
    "import { Pool } from 'pg';",
    "export const pool = new Pool({ host: '127.0.0.1', port: 5439, max: 4 });",
    "export async function query(sql: string, params?: any[]) {",
    "  const client = await pool.connect();",
    "  try { return await client.query(sql, params); }",
    "  finally { client.release(); }",
    "}",
    "export async function health() { return query('SELECT 1'); }",
    "export function closePool() { return pool.end(); }"
  ].join("\n");
  const rc = foldToolOutput(code);
  assert.equal(rc.folded, false);
  assert.equal(rc.text, code);
});

test("foldLogs runs on recent tool outputs on arrival and can be disabled with foldLogs=false", () => {
  const noisy = [
    "=== api.log ===",
    ...Array.from({ length: 30 }, (_, i) => `2026-12-31T16:00:${String(i).padStart(2, "0")}Z INFO ok req=${i} 200 11ms`),
    "ERROR ECONNREFUSED 127.0.0.1:5439"
  ].join("\n");

  const on = optimizePayload({ messages: [{ role: "tool", content: noisy }] });
  assert.equal(on.stats.foldedTools, 1);
  assert.match(on.data.messages[0].content, /llmdiet folded 28 similar lines/);
  assert.match(on.data.messages[0].content, /ECONNREFUSED/);

  const off = optimizePayload({ messages: [{ role: "tool", content: noisy }] }, { foldLogs: false });
  assert.equal(off.stats.foldedTools, 0);
  assert.equal(off.data.messages[0].content, noisy);
});

test("Anthropic /v1/messages: folds recent tool_result, smart-prunes stale, preserves cache_control & current thinking signature", () => {
  const noisyLog = [
    "=== server.log ===",
    ...Array.from({ length: 35 }, (_, i) => `2026-12-31T16:00:${String(i).padStart(2, "0")}Z INFO worker-${i % 4} GET /ok?p=${i} 200 10ms`),
    "ERROR ERR_POOL_EXHAUSTED on 127.0.0.1:5439"
  ].join("\n");

  const payload = {
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    system: [{ type: "text", text: "Base Claude prompt", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "bash", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: "Check server" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "old internal reasoning ".repeat(20), signature: "sig_old" },
          { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "cat server.log" } }
        ]
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_1", content: noisyLog }]
      },
      { role: "user", content: "Now check worker" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "current turn reasoning", signature: "sig_cur" },
          { type: "tool_use", id: "tu_2", name: "bash", input: { cmd: "cat worker.log" } }
        ]
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_2", content: noisyLog }]
      }
    ]
  };

  const { data, stats } = optimizePayload(payload, { keepRecentTools: 1, pruneBatch: 1, mode: "caveman" });
  // System cache_control block stays untouched, directive appended as new block
  assert.equal(data.system.length, 2);
  assert.deepEqual(data.system[0].cache_control, { type: "ephemeral" });
  assert.match(data.system[1].text, /\[LLMDIET PROTOCOL\]/);

  // Old thinking stripped (before last human turn), current-turn thinking preserved
  assert.equal(data.messages[1].content.some((b) => b.type === "thinking"), false);
  assert.equal(data.messages[4].content.some((b) => b.type === "thinking" && b.signature === "sig_cur"), true);
  assert.equal(stats.strippedReasoning, 1);

  // Stale tool_result smart-pruned keeping key facts; recent tool_result folded in-place
  assert.match(data.messages[2].content[0].content, /llmdiet pruned older tool output/);
  assert.match(data.messages[2].content[0].content, /ERR_POOL_EXHAUSTED/);
  assert.match(data.messages[5].content[0].content, /llmdiet folded 33 similar lines/);
  assert.match(data.messages[5].content[0].content, /ERR_POOL_EXHAUSTED/);
  assert.equal(stats.prunedTools, 1);
  assert.equal(stats.foldedTools, 1);
});

test("Anthropic /v1/messages: loop breaker sets Anthropic tool_choice={type:'none'} and unlocks on human reply", () => {
  const msgs = [{ role: "user", content: "Fix it" }];
  for (let i = 1; i <= 6; i++) {
    msgs.push({ role: "assistant", content: [{ type: "tool_use", id: `tu_${i}`, name: "bash", input: { cmd: `run_${i}.py` } }] });
    msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `tu_${i}`, content: `Traceback: ValueError: bad port 5439 in run_${i}.py` }] });
  }
  const tripped = optimizePayload({
    system: "Agent",
    tools: [{ name: "bash", input_schema: { type: "object" } }],
    messages: msgs
  });
  assert.equal(tripped.stats.loopAction, "hard_break");
  assert.deepEqual(tripped.data.tool_choice, { type: "none" });
  assert.match(tripped.data.messages.at(-1).content.at(-1).text, /CIRCUIT-BREAKER/);

  // Human reply immediately unlocks
  const unlocked = optimizePayload({
    system: "Agent",
    tools: [{ name: "bash", input_schema: { type: "object" } }],
    messages: [...msgs, { role: "user", content: "Try port 5432 instead" }]
  });
  assert.equal(unlocked.stats.loopAction, "none");
  assert.equal(unlocked.data.tool_choice, undefined);
});

test("Google Gemini generateContent: folds/prunes functionResponse, preserves thoughtSignature, trips toolConfig NONE", () => {
  const noisyLog = [
    "=== api.log ===",
    ...Array.from({ length: 30 }, (_, i) => `2026-12-31T16:00:${String(i).padStart(2, "0")}Z INFO req=${i} 200 12ms`),
    "ERROR ECONNREFUSED 127.0.0.1:5439"
  ].join("\n");

  const payload = {
    systemInstruction: { parts: [{ text: "Gemini coding agent" }] },
    tools: [{ functionDeclarations: [{ name: "run_cmd" }] }],
    contents: [
      { role: "user", parts: [{ text: "Inspect api" }] },
      {
        role: "model",
        parts: [
          { thought: true, text: "unsigned old thought ".repeat(15) },
          { thought: true, text: "signed thought kept", thoughtSignature: "sig_abc" },
          { functionCall: { name: "run_cmd", args: { cmd: "cat api.log" } } }
        ]
      },
      {
        role: "user",
        parts: [{ functionResponse: { name: "run_cmd", response: { output: noisyLog } } }]
      },
      { role: "user", parts: [{ text: "Check again", inlineData: { mimeType: "image/png", data: "AAAA" } }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "run_cmd", args: { cmd: "cat api2.log" } } }]
      },
      {
        role: "user",
        parts: [{ functionResponse: { name: "run_cmd", response: { output: noisyLog } } }]
      }
    ]
  };

  const { data, stats } = optimizePayload(payload, { keepRecentTools: 1, pruneBatch: 1, mode: "caveman", stripImages: true });
  assert.match(data.systemInstruction.parts.at(-1).text, /\[LLMDIET PROTOCOL\]/);
  assert.equal(stats.strippedReasoning, 1);
  // Unsigned thought stripped, thoughtSignature preserved
  assert.equal(data.contents[1].parts.some((p) => p.thoughtSignature === "sig_abc"), true);
  assert.equal(data.contents[1].parts.some((p) => p.thought && !p.thoughtSignature), false);
  // Stale functionResponse keeps object structure + key facts; recent folded
  assert.equal(typeof data.contents[2].parts[0].functionResponse.response, "object");
  assert.match(data.contents[2].parts[0].functionResponse.response.output, /llmdiet pruned older tool output/);
  assert.match(data.contents[2].parts[0].functionResponse.response.output, /ECONNREFUSED/);
  assert.match(data.contents[5].parts[0].functionResponse.response.output, /llmdiet folded 28 similar lines/);

  // Gemini hard loop breaker sets toolConfig.functionCallingConfig.mode = "NONE"
  const loopContents = [{ role: "user", parts: [{ text: "Fix build" }] }];
  for (let i = 1; i <= 6; i++) {
    loopContents.push({ role: "model", parts: [{ functionCall: { name: "run_cmd", args: { cmd: `t${i}` } } }] });
    loopContents.push({ role: "user", parts: [{ functionResponse: { name: "run_cmd", response: { error: `Error: ECONNREFUSED on try ${i}` } } }] });
  }
  const tripped = optimizePayload({
    tools: [{ functionDeclarations: [{ name: "run_cmd" }] }],
    contents: loopContents
  });
  assert.equal(tripped.stats.loopAction, "hard_break");
  assert.equal(tripped.data.toolConfig?.functionCallingConfig?.mode, "NONE");
});

test("proxy routes and optimizes Anthropic /v1/messages and Gemini :streamGenerateContent end-to-end", async () => {
  const seen = [];
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const upPort = mockUpstream.address().port;
  const proxy = createProxyServer({ upstream: `http://127.0.0.1:${upPort}`, keepRecentTools: 1, pruneBatch: 1, quiet: true });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const pxPort = proxy.address().port;

  // 1. Anthropic /v1/messages
  const r1 = await fetch(`http://127.0.0.1:${pxPort}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      system: "Sys",
      messages: [
        { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "OLD".repeat(200) }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "2", content: "NEW" }] }
      ]
    })
  });
  assert.equal(r1.status, 200);
  assert.match(seen[0].body.messages[0].content[0].content, /llmdiet pruned/);

  // 2. Gemini :streamGenerateContent?alt=sse
  const r2 = await fetch(`http://127.0.0.1:${pxPort}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [
        { role: "user", parts: [{ functionResponse: { name: "bash", response: { output: "OLD".repeat(200) } } }] },
        { role: "user", parts: [{ functionResponse: { name: "bash", response: { output: "NEW" } } }] }
      ]
    })
  });
  assert.equal(r2.status, 200);
  assert.match(seen[1].body.contents[0].parts[0].functionResponse.response.output, /llmdiet pruned/);

  await new Promise((r) => proxy.close(r));
  await new Promise((r) => mockUpstream.close(r));
});
