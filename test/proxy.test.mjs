import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { once } from "node:events";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDeepSeekBody, createProxyServer } from "../src/proxy.mjs";
import { createAccountPool } from "../src/accounts.mjs";
import { requestModel, safeCloseCode, websocketTarget } from "../src/websocket-proxy.mjs";

const ROUTER_TOKEN = "A".repeat(43);

function route(proxyUrl, path = "/v1/responses") {
  return `${proxyUrl}/${ROUTER_TOKEN}${path}`;
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  server.closeAllConnections?.();
  server.close();
  await once(server, "close");
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

test("routes Flash and legacy task aliases to the current Flash model", async (t) => {
  const observed = [];
  const upstream = http.createServer(async (request, response) => {
    observed.push({
      path: request.url,
      authorization: request.headers.authorization,
      body: JSON.parse(await bodyOf(request)),
    });
    const stream = "event: response.output_text.delta\ndata: {\"delta\":\"ok\"}\n\n"
      + "event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n";
    const compressed = gzipSync(stream);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "content-encoding": "gzip",
      "content-length": compressed.length,
    });
    response.end(compressed);
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    chatGptBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  for (const [pickerModel, wireModel] of [
    ["deepseek/deepseek-flash", "deepseek-flash"],
    ["deepseek-flash", "deepseek-flash"],
    ["deepseek/deepseek-v4-flash", "deepseek-flash"],
    ["deepseek/deepseek-v4-pro", "deepseek-flash"],
    ["deepseek-v4-pro", "deepseek-flash"],
  ]) {
    const codexBody = zstdCompressSync(JSON.stringify({
      model: pickerModel,
      stream: true,
      metadata: { unsupported: true },
      previous_response_id: "unsupported",
      input: [
        { id: "msg_1", type: "agent_message", content: "prior answer" },
        { id: "call_1", type: "function_call_output", call_id: "call_7", output: "done" },
      ],
    }));
    const response = await fetch(route(proxyUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "zstd", authorization: "Bearer client-token" },
      body: codexBody,
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), null);
    assert.match(await response.text(), /response\.completed/);
    const request = observed.at(-1);
    assert.equal(request.path, "/responses");
    assert.equal(request.authorization, "Bearer test-key");
    assert.equal(request.body.model, wireModel);
    assert.deepEqual(request.body.reasoning, { effort: "max" });
    assert.equal(request.body.store, false);
    assert.equal("previous_response_id" in request.body, false);
    assert.equal("metadata" in request.body, false);
    assert.deepEqual(request.body.input[0], { type: "message", role: "assistant", content: "prior answer" });
    assert.deepEqual(request.body.input[1], { type: "function_call_output", call_id: "call_7", output: "done" });
  }
});

test("adapts Codex remote compaction v2 to a DeepSeek summary and restores it on replay", async (t) => {
  const observed = [];
  const summary = "The user approved the router fix; tests and a restart are still pending.";
  const upstream = http.createServer(async (request, response) => {
    observed.push(JSON.parse(await bodyOf(request)));
    if (observed.length === 1) {
      const item = {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: summary }],
      };
      const stream = [
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_upstream",
            output: [item],
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          },
        })}\n\n`,
      ].join("");
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(stream);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    chatGptBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const compactResponse = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-v4-pro",
      stream: true,
      tools: [{ type: "function", name: "shell" }],
      parallel_tool_calls: true,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Fix it" }] },
        { type: "compaction_trigger" },
      ],
    }),
  });
  assert.equal(compactResponse.status, 200);
  const compactStream = await compactResponse.text();
  const events = compactStream
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
  const compactItem = events.find((event) => event.type === "response.output_item.done")?.item;
  const completed = events.find((event) => event.type === "response.completed")?.response;
  assert.equal(compactItem?.type, "compaction");
  assert.equal(completed?.model, "deepseek-flash");
  assert.match(compactItem.encrypted_content, /^dscodex-compaction-v1:/);
  assert.equal(compactItem.encrypted_content.includes(summary), false);
  assert.equal(observed[0].input.some((item) => item.type === "compaction_trigger"), false);
  assert.equal("tools" in observed[0], false);
  assert.equal("parallel_tool_calls" in observed[0], false);
  assert.equal(observed[0].model, "deepseek-flash");
  assert.match(observed[0].input.at(-1).content[0].text, /compact handoff summary/i);

  const replayResponse = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-v4-pro",
      input: [
        compactItem,
        { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
      ],
    }),
  });
  assert.equal(replayResponse.status, 200);
  await replayResponse.text();
  assert.equal(observed[1].input.some((item) => item.type === "compaction"), false);
  const restored = observed[1].input.find((item) => item.role === "assistant");
  assert.match(restored.content[0].text, /Compacted prior context/);
  assert.match(restored.content[0].text, /tests and a restart are still pending/);
  const gptReplay = await fetch(route(proxyUrl), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: [compactItem] }),
  });
  assert.equal(gptReplay.status, 200);
  await gptReplay.text();
  assert.deepEqual(observed[2].input, [{
    type: "message", role: "assistant",
    content: [{ type: "output_text", text: `[Compacted prior context]\n${summary}` }],
  }]);

});

test("drops compaction items that cannot be decrypted instead of forwarding them", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = JSON.parse(await bodyOf(request));
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-v4-flash",
      input: [
        { type: "compaction", id: "cmp_gpt", encrypted_content: "gpt-sealed-blob" },
        { type: "compaction", id: "cmp_tampered", encrypted_content: "dscodex-compaction-v1:not-valid" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
      ],
    }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(observed.input.some((item) => item.type === "compaction"), false);
  assert.deepEqual(observed.input, [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
  ]);
});

test("preserves explicit High reasoning", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = JSON.parse(await bodyOf(request));
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client-token" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", reasoning: { effort: "high", summary: "auto" } }),
  });
  assert.deepEqual(observed.reasoning, { effort: "high" });
});

test("maps stale lower Codex efforts onto DeepSeek High", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = JSON.parse(await bodyOf(request));
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client-token" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", reasoning: { effort: "medium" } }),
  });
  assert.deepEqual(observed.reasoning, { effort: "high" });
});

test("forwards native GPT models to ChatGPT Codex with OAuth headers", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = {
      path: request.url,
      authorization: request.headers.authorization,
      account: request.headers["chatgpt-account-id"],
      fedramp: request.headers["x-openai-fedramp"],
      memgen: request.headers["x-openai-memgen-request"],
      residency: request.headers["x-openai-internal-codex-residency"],
      responsesLite: request.headers["x-openai-internal-codex-responses-lite"],
      version: request.headers.version,
      body: JSON.parse(await bodyOf(request)),
    };
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":true}');
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    chatGptBaseUrl: `${upstreamUrl}/backend-api/codex`,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const original = { model: "gpt-5.6-sol", reasoning: { effort: "high" }, input: "hello" };
  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer oauth-token",
      "chatgpt-account-id": "acct-test",
      "x-openai-fedramp": "true",
      "x-openai-memgen-request": "true",
      "x-openai-internal-codex-residency": "us",
      "x-openai-internal-codex-responses-lite": "true",
      version: "0.test",
    },
    body: JSON.stringify(original),
  });
  assert.equal(response.status, 200);
  assert.equal(observed.path, "/backend-api/codex/responses");
  assert.equal(observed.authorization, "Bearer oauth-token");
  assert.equal(observed.account, "acct-test");
  assert.equal(observed.fedramp, "true");
  assert.equal(observed.memgen, "true");
  assert.equal(observed.residency, "us");
  assert.equal(observed.responsesLite, "true");
  assert.equal(observed.version, "0.test");
  assert.deepEqual(observed.body, original);
});

test("forwards Responses Lite to the remote compaction endpoint", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = {
      path: request.url,
      responsesLite: request.headers["x-openai-internal-codex-responses-lite"],
      body: JSON.parse(await bodyOf(request)),
    };
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"output":[{"type":"compaction_summary","encrypted_content":"opaque"}]}');
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    chatGptBaseUrl: `${upstreamUrl}/backend-api/codex`,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const original = { model: "gpt-5.6-sol", input: [{ role: "user", content: "compact me" }] };
  const response = await fetch(route(proxyUrl, "/v1/responses/compact"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openai-internal-codex-responses-lite": "true",
    },
    body: JSON.stringify(original),
  });

  assert.equal(response.status, 200);
  assert.equal(observed.path, "/backend-api/codex/responses/compact");
  assert.equal(observed.responsesLite, "true");
  assert.deepEqual(observed.body, original);
  assert.deepEqual(await response.json(), {
    output: [{ type: "compaction_summary", encrypted_content: "opaque" }],
  });
});

test("does not forward ChatGPT authentication metadata to DeepSeek", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = { ...request.headers };
    await bodyOf(request);
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "deepseek-test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: {
      authorization: "Bearer oauth-token",
      "chatgpt-account-id": "acct-test",
      session_id: "session-underscore-test",
      "session-id": "session-test",
      "thread-id": "thread-test",
      "user-agent": "codex-test",
      "x-oai-attestation": "attestation-test",
      "x-codex-turn-metadata": "metadata-test",
    },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", input: "hello" }),
  });

  assert.equal(response.status, 200);
  assert.equal(observed.authorization, "Bearer deepseek-test-key");
  assert.equal(observed["user-agent"], "codex-test");
  assert.equal(observed["chatgpt-account-id"], undefined);
  assert.equal(observed.session_id, undefined);
  assert.equal(observed["session-id"], undefined);
  assert.equal(observed["thread-id"], undefined);
  assert.equal(observed["x-oai-attestation"], undefined);
  assert.equal(observed["x-codex-turn-metadata"], undefined);
});

test("keeps pooled loopback connections alive past the Codex client idle timeout", async (t) => {
  const proxy = createProxyServer({ logger: { info() {}, error() {} }, routerToken: ROUTER_TOKEN });
  await listen(proxy);
  t.after(async () => { await close(proxy); });
  // The Codex HTTP client pools connections with a ~90s idle timeout; a shorter
  // server timeout makes the client reuse connections the server just closed.
  assert.ok(proxy.keepAliveTimeout > 90_000);
  assert.ok(proxy.headersTimeout > proxy.keepAliveTimeout);
});

test("requires a router token and rejects oversized compressed bodies", async (t) => {
  assert.throws(() => createProxyServer({ logger: { info() {}, error() {} } }), /routerToken is required/);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    routerToken: ROUTER_TOKEN,
    maxRequestBytes: 256,
    maxDecodedBytes: 32,
    logger: { info() {}, error() {} },
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });

  const tooLarge = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: "x".repeat(1_000) }),
  });
  assert.equal(tooLarge.status, 413);

  const compressed = gzipSync(JSON.stringify({ model: "gpt-5.6-sol", input: "x".repeat(1_000) }));
  const decompressionBomb = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: compressed,
  });
  assert.equal(decompressionBomb.status, 413);
});

test("shutdown requires the per-instance token", async (t) => {
  const shutdownToken = "B".repeat(43);
  let shutdownCalls = 0;
  const proxy = createProxyServer({
    routerToken: ROUTER_TOKEN,
    shutdownToken,
    onShutdown: () => { shutdownCalls += 1; },
    logger: { info() {}, error() {} },
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });

  const rejected = await fetch(route(proxyUrl, "/_dscodex/shutdown"), {
    method: "POST",
    headers: { "x-dscodex-shutdown-token": "C".repeat(43) },
  });
  assert.equal(rejected.status, 401);
  const accepted = await fetch(route(proxyUrl, "/_dscodex/shutdown"), {
    method: "POST",
    headers: { "x-dscodex-shutdown-token": shutdownToken },
  });
  assert.equal(accepted.status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownCalls, 1);
});

test("returns an explicit error when a DeepSeek model is selected without a key", async (t) => {
  const proxy = createProxyServer({ deepSeekKey: "", logger: { info() {}, error() {} }, routerToken: ROUTER_TOKEN });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  for (const model of ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"]) {
    const response = await fetch(route(proxyUrl), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer client-token" },
      body: JSON.stringify({ model }),
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error.message, /DEEPSEEK_API_KEY/);
  }
});

test("rejects requests without the router token, while OAuth remains optional", async (t) => {
  let upstreamHits = 0;
  const upstream = http.createServer(async (request, response) => {
    upstreamHits += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(`${proxyUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", input: "hello" }),
  });
  assert.equal(response.status, 404);
  assert.equal(upstreamHits, 0);
  assert.match((await response.json()).error.message, /not found/i);

  const authorized = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", input: "hello" }),
  });
  assert.equal(authorized.status, 200);
  assert.equal(upstreamHits, 1);
});

// Which path the router uses is not visible from outside, and a proxy in the
// environment is silently ignored unless --use-env-proxy is set. /health now says
// which of the two is in play instead of leaving it to netstat forensics.
test("health reports the outbound proxy actually in use", async (t) => {
  const keys = ["DSCODEX_HTTPS_PROXY", "DSCODEX_HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "NODE_OPTIONS"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const readHealth = async () => {
    const server = createProxyServer({ logger: { info() {}, error() {} }, routerToken: ROUTER_TOKEN });
    const url = await listen(server);
    try {
      const response = await fetch(`${url}/${ROUTER_TOKEN}/health`);
      return (await response.json()).upstream_proxy;
    } finally {
      await close(server);
    }
  };

  for (const key of keys) delete process.env[key];
  assert.equal(await readHealth(), "direct");

  // A stored proxy with the flag off is present but ignored: undici only honours the
  // environment when the process was started with --use-env-proxy.
  process.env.HTTPS_PROXY = "http://user:secret@127.0.0.1:10808";
  delete process.env.NODE_OPTIONS;
  const ignored = await readHealth();
  assert.match(ignored, /127\.0\.0\.1:10808/);
  assert.match(ignored, /ignored/);
  // Credentials must never leak back out through the health endpoint.
  assert.equal(ignored.includes("secret"), false);

  process.env.NODE_OPTIONS = "--use-env-proxy";
  const active = await readHealth();
  assert.match(active, /127\.0\.0\.1:10808/);
  assert.equal(/ignored/.test(active), false);
});

// Regression: a burst of ECONNRESET on the way to chatgpt.com surfaced as a hard 502
// the moment it happened. Codex spends its five reconnect attempts on that and then
// abandons the running task, even though the path recovers within seconds.
//   unexpected status 502 Bad Gateway: DSCodex upstream request failed, url: ...
test("retries a transient upstream failure instead of failing the run", async (t) => {
  let resets = 2;
  let served = 0;
  const upstream = http.createServer((request, response) => {
    served += 1;
    response.setHeader("content-type", "application/json");
    response.end('{"ok":true}');
  });
  // Kill the first few connections before any response goes out, which is what a
  // failing proxy in front of chatgpt.com looks like from here.
  upstream.on("connection", (socket) => {
    if (resets > 0) {
      resets -= 1;
      socket.destroy();
    }
  });
  const proxy = createProxyServer({
    chatGptBaseUrl: await listen(upstream),
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
    upstreamRetryDelaysMs: [1, 1, 1],
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
  });
  assert.equal(response.status, 200);
  await response.text();
  // Both resets were absorbed: the client never learns about them.
  assert.equal(resets, 0);
  assert.equal(served, 1);
});

// A failing attempt is not instant — a blocked handshake takes seconds to surface —
// so an unbounded retry list would hold one request longer than Codex's own retry
// window. The budget stops retrying even while delays remain.
test("stops retrying once the upstream retry budget is spent", async (t) => {
  let connections = 0;
  const upstream = http.createServer(() => {});
  upstream.on("connection", (socket) => {
    connections += 1;
    socket.destroy();
  });
  const proxy = createProxyServer({
    chatGptBaseUrl: await listen(upstream),
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
    upstreamRetryDelaysMs: [1, 1, 1, 1, 1],
    upstreamRetryBudgetMs: 0,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
  });
  assert.equal(response.status, 502);
  await response.text();
  // Exactly one attempt: a zero budget must not spend any of the delay list.
  assert.equal(connections, 1);
});

// The client cancelling a run (or its own retry after a disconnect) aborts the
// upstream request on purpose. Retrying that would resurrect work the user stopped.
test("does not retry an upstream request the client cancelled", async (t) => {
  let hits = 0;
  const upstream = http.createServer(() => {
    hits += 1;
    // Never respond: the client will cancel while this is in flight.
  });
  const proxy = createProxyServer({
    chatGptBaseUrl: await listen(upstream),
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
    upstreamRetryDelaysMs: [5, 5, 5],
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const client = new AbortController();
  const pending = fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
    signal: client.signal,
  }).catch(() => "cancelled");
  await waitUntil(() => hits >= 1);
  client.abort();
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(hits, 1);
});

// The original error hid both the failing direction and the transport reason, which
// made a dead proxy look identical to a broken router.
test("names the failing upstream and the transport reason in a 502", async (t) => {
  // Bind a port and release it again: connecting then produces a real ECONNREFUSED
  // instead of the client-side "bad port" guard that low ports trigger.
  const placeholder = http.createServer();
  const deadUrl = await listen(placeholder);
  await close(placeholder);

  const proxy = createProxyServer({
    chatGptBaseUrl: deadUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
    upstreamRetryDelaysMs: [1],
    upstreamRetryBudgetMs: 20,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
  });
  assert.equal(response.status, 502);
  const { error } = await response.json();
  assert.match(error.message, /chatgpt/);
  assert.match(error.message, new RegExp(new URL(deadUrl).host.replace(".", "\\.")));
  assert.match(error.message, /ECONNREFUSED/);
});

// A truncated upstream body is the one failure that cannot be retried: the 200
// headers are already out, so the client loses a half-generated response. It used to
// be logged identically to a normal client cancel, which buried it in noise.
test("separates a truncated upstream body from a client cancellation", async (t) => {
  const lines = [];
  const logger = {
    info: (line) => lines.push({ level: "info", line }),
    error: (line) => lines.push({ level: "error", line }),
  };
  // Sends 200 plus one chunk, then drops the connection mid-body.
  const truncating = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("event: response.created\n\n");
    setTimeout(() => response.socket.destroy(), 30);
  });
  const proxy = createProxyServer({
    chatGptBaseUrl: await listen(truncating),
    logger,
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(truncating); });

  await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
  }).then((response) => response.text()).catch(() => "truncated");

  const failure = lines.find((entry) => entry.level === "error");
  assert.equal(Boolean(failure), true, "a truncated body must be logged as an error");
  assert.match(failure.line, /body truncated/);
});

test("logs a client cancellation as info, not as an upstream failure", async (t) => {
  const lines = [];
  const logger = {
    info: (line) => lines.push({ level: "info", line }),
    error: (line) => lines.push({ level: "error", line }),
  };
  // Holds the stream open so the client can walk away mid-response.
  const holding = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("event: response.created\n\n");
  });
  const proxy = createProxyServer({
    chatGptBaseUrl: await listen(holding),
    logger,
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(holding); });

  const client = new AbortController();
  const pending = fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
    signal: client.signal,
  }).then((response) => response.text()).catch(() => "cancelled");
  await waitUntil(() => lines.some((entry) => entry.level === "info" && /-> 200/.test(entry.line)));
  client.abort();
  await pending;
  await waitUntil(() => lines.some((entry) => /client disconnected/.test(entry.line)));

  assert.equal(lines.some((entry) => entry.level === "error"), false);
});

const shape = (items) =>
  items.map((item) =>
    item.type === "message" ? `${item.role}:${item.content[0].text}`
      : item.type === "reasoning" ? `reasoning:${item.content[0].text}`
        : `${item.type}:${item.call_id}`);

const say = (role, text) => ({ type: "message", role, content: [{ type: "input_text", text }] });
const think = (text) => ({ type: "reasoning", content: [{ type: "reasoning_text", text }] });

test("re-pairs a tool output with its call when hook context is interleaved", () => {
  const body = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      say("developer", "GitNexus index is stale"),
      { type: "function_call_output", call_id: "c1", output: "ok" },
      { type: "custom_tool_call", call_id: "p1", name: "apply_patch", input: "*** Begin Patch" },
      say("developer", "hook again"),
      { type: "custom_tool_call_output", call_id: "p1", output: "done" },
    ],
  });

  assert.deepEqual(shape(body.input), [
    "user:u1",
    "reasoning:r1",
    "function_call:c1",
    "function_call_output:c1",
    "developer:GitNexus index is stale",
    "custom_tool_call:p1",
    "custom_tool_call_output:p1",
    "developer:hook again",
  ]);
});

test("leaves conversation order alone when a tool call has no output", () => {
  const input = [
    say("user", "u1"),
    think("r1"),
    { type: "function_call", call_id: "orphan", name: "shell", arguments: "{}" },
    say("user", "never mind, do this instead"),
    think("r2"),
    { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" },
    { type: "function_call_output", call_id: "c2", output: "ok" },
    say("user", "u3"),
  ];

  const body = buildDeepSeekBody({ model: "deepseek/deepseek-v4-flash", input });
  assert.deepEqual(shape(body.input), shape(input));
});

test("gives each parallel tool call its own reasoning without leaking it into later turns", () => {
  const parallel = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "a" },
      { type: "function_call_output", call_id: "c2", output: "b" },
    ],
  });
  assert.deepEqual(shape(parallel.input), [
    "user:u1",
    "reasoning:r1",
    "function_call:c1",
    "function_call_output:c1",
    "reasoning:r1",
    "function_call:c2",
    "function_call_output:c2",
    "user:[dscodex] Continue from the tool results above.",
  ]);
  assert.notEqual(parallel.input[1], parallel.input[4]);

  // Codex emits an assistant preamble between the reasoning and the calls; that
  // message is part of the same turn, so the extra call still needs a copy.
  const withPreamble = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      say("assistant", "Checking two things"),
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "a" },
      { type: "function_call_output", call_id: "c2", output: "b" },
    ],
  });
  assert.deepEqual(shape(withPreamble.input), [
    "user:u1",
    "reasoning:r1",
    "assistant:Checking two things",
    "function_call:c1",
    "function_call_output:c1",
    "reasoning:r1",
    "function_call:c2",
    "function_call_output:c2",
    "user:[dscodex] Continue from the tool results above.",
  ]);

  // A second turn that carries no reasoning of its own must not inherit the first turn's.
  const sequential = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "a" },
      { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c2", output: "b" },
    ],
  });
  assert.equal(sequential.input.filter((item) => item.type === "reasoning").length, 1);
});

test("never asks DeepSeek for parallel tool calls", () => {
  const body = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    parallel_tool_calls: true,
    input: [say("user", "u1")],
  });
  assert.equal(body.parallel_tool_calls, false);
});

// Regression: a sub-agent message carries an OpenAI-sealed content part that
// DeepSeek cannot parse, and it stayed in the history so every later turn failed:
//   Failed to deserialize the JSON body into the target type: input: unknown
//   variant `encrypted_content`, expected one of `input_text`, `output_text`,
//   `input_image`, `input_file`
test("drops content parts DeepSeek cannot parse and keeps the rest of the item", () => {
  const sealed = { type: "encrypted_content", encrypted_content: "gAAAAABqqYBwmXnat3zVrX7g" };
  const header = { type: "input_text", text: "Message Type: MESSAGE\nSender: /root/task1_ledger" };
  const body = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      { type: "agent_message", id: "amsg_1", author: "/root", recipient: "/root", content: [header, sealed] },
      { type: "agent_message", id: "amsg_2", author: "/root", recipient: "/root", content: [sealed] },
      think("r1"),
      { type: "reasoning", content: [{ type: "reasoning_text", text: "keep" }, sealed], summary: [], encrypted_content: "gAAAAABqqYBwmXnat3zVrX7g" },
      { type: "reasoning", content: [sealed] },
      { type: "message", role: "assistant", content: [{ type: "reasoning_text", text: "foreign" }, { type: "output_text", text: "answer" }] },
    ],
  });

  assert.deepEqual(shape(body.input), [
    "user:u1",
    `assistant:${header.text}`,
    "reasoning:r1",
    "reasoning:keep",
    "assistant:answer",
  ]);
  assert.deepEqual(body.input[1].content, [header]);
  assert.deepEqual(body.input[3].content, [{ type: "reasoning_text", text: "keep" }]);
  // reasoning_text survives inside a reasoning item but not inside a message, and an
  // item-level encrypted_content is an unknown *field* to DeepSeek, not a part.
  assert.equal(body.input[3].encrypted_content, "gAAAAABqqYBwmXnat3zVrX7g");
});

// Regression: a Codex sub-agent message reaches the session with no `content` field
// at all (its payload was a sealed part that was never persisted). Converting it to a
// message made DeepSeek reject the whole request mid-run:
//   Failed to deserialize the JSON body into the target type: input: missing field
//   `content`
test("drops messages that would arrive without a content field", () => {
  const sealed = { type: "encrypted_content", encrypted_content: "gAAAAABqqYBwmXnat3zVrX7g" };
  const body = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      { type: "agent_message", id: "amsg_1", author: "/root", recipient: "/root" },
      { type: "agent_message", id: "amsg_2", author: "/root", recipient: "/root", content: [] },
      { type: "agent_message", id: "amsg_3", author: "/root", recipient: "/root", content: [sealed] },
      { type: "message", role: "assistant", id: "msg_1" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "kept" }] },
    ],
  });

  assert.deepEqual(shape(body.input), ["user:u1", "assistant:kept"]);
  // Every surviving message must carry content DeepSeek can deserialize.
  for (const item of body.input) {
    if (item.type !== "message") continue;
    assert.equal(typeof item.content === "string" || Array.isArray(item.content), true);
  }
});

// Regression: Codex writes an assistant summary after a turn's tool results, and
// DeepSeek rejects any replay whose last tool output is never followed by a user
// turn. Because that tail went into the session history, every later request failed
// the same way — Codex reported it mid-run as:
//   The `reasoning_text` in the thinking mode must be passed back to the API.
// Verified against api.deepseek.com (2026-09-16): the trigger is the missing user
// turn, not the tool name, the output payload, the arguments, or the declared
// `tools`. An assistant message or a reasoning item does not close a turn.
test("closes a tool turn that no user message ever ended", () => {
  const body = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      { type: "custom_tool_call", call_id: "c1", name: "exec", input: "ls" },
      { type: "custom_tool_call_output", call_id: "c1", output: "ok" },
      say("assistant", "Ran ls; three files."),
    ],
  });

  // The tool history stays; only a closing user turn is added, carrying the text
  // Codex had attributed to the assistant.
  assert.deepEqual(shape(body.input), [
    "user:u1",
    "reasoning:r1",
    "custom_tool_call:c1",
    "custom_tool_call_output:c1",
    "assistant:Ran ls; three files.",
    "user:[dscodex] Continue from the tool results above.\n\nRan ls; three files.",
  ]);
  assert.equal(body.input.at(-1).role, "user");

  // A bare tool output with nothing after it needs no text to close.
  const bare = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      { type: "function_call", call_id: "c1", name: "exec", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
    ],
  });
  assert.deepEqual(shape(bare.input), [
    "user:u1",
    "function_call:c1",
    "function_call_output:c1",
    "user:[dscodex] Continue from the tool results above.",
  ]);
});

// A reasoning item does not close a turn either, so it must not suppress the repair;
// but the repair must not fire when a user turn already closed it.
test("closes on a trailing reasoning item and leaves closed turns alone", () => {
  const reasoningTail = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      { type: "function_call", call_id: "c1", name: "spawn_agent", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "{}" },
      think("thinking about the agent result"),
    ],
  });
  assert.deepEqual(shape(reasoningTail.input), [
    "user:u1",
    "function_call:c1",
    "function_call_output:c1",
    "reasoning:thinking about the agent result",
    "user:[dscodex] Continue from the tool results above.",
  ]);

  const closedByUser = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      { type: "function_call", call_id: "c1", name: "send_message", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "delivered" },
      say("assistant", "Message sent."),
      say("user", "now do the next thing"),
    ],
  });
  assert.deepEqual(shape(closedByUser.input), [
    "user:u1",
    "function_call:c1",
    "function_call_output:c1",
    "assistant:Message sent.",
    "user:now do the next thing",
  ]);

  // Nothing to close: a prompt and an assistant-only exchange are left untouched.
  const prompt = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [say("user", "just answer this")],
  });
  assert.deepEqual(shape(prompt.input), ["user:just answer this"]);

  const assistantOnly = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [say("user", "u1"), say("assistant", "hi")],
  });
  assert.deepEqual(shape(assistantOnly.input), ["user:u1", "assistant:hi"]);
});

// Regression: the `upgrade` handler used to leave its detached socket without an
// error listener, so a client reset raised an unhandled 'error' event and took
// the whole router down — Codex then sat in "reconnecting" until a manual start.
test("survives a client reset on an upgrade attempt", async (t) => {
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { port } = proxy.address();

  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    "GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\n"
    + "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  socket.resetAndDestroy();
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Still serving: an unhandled 'error' event would have killed this process.
  const response = await fetch(route(proxyUrl, "/v1/models"));
  assert.equal(response.status, 200);
});

for (const compressed of [false, true]) {
  test(`GPT replay strips only foreign reasoning and resets encoding: ${compressed}`, async (t) => {
    let observed;
    const upstream = http.createServer(async (request, response) => {
      observed = { headers: request.headers, body: JSON.parse(await bodyOf(request)) };
      response.end('{}');
    });
    const proxy = createProxyServer({ chatGptBaseUrl: await listen(upstream), routerToken: ROUTER_TOKEN, logger: { info() {}, error() {} } });
    const url = await listen(proxy);
    t.after(async () => { await close(proxy); await close(upstream); });
    const retained = [
      { type: "reasoning", encrypted_content: "gpt-sealed", content: [{ type: "reasoning_text", text: "native" }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "keep" }] },
      { type: "message", role: "user", content: "reasoning_text is literal user text" },
      { type: "compaction", encrypted_content: "gpt-compaction" },
      { type: "function_call", call_id: "call_1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "done" },
    ];
    const body = JSON.stringify({ model: "gpt-5.6-sol", input: [
      ...retained.slice(0, 3),
      { type: "reasoning", encrypted_content: null, content: [{ type: "reasoning_text", text: "foreign" }] },
      { type: "reasoning", content: [{ type: "reasoning_text", text: "foreign without encryption field" }] },
      { type: "compaction", encrypted_content: "dscodex-compaction-v1:rotated-or-invalid" },
      ...retained.slice(3),
    ] });
    const response = await fetch(route(url), { method: "POST", headers: {
      "content-type": "application/json", ...(compressed ? { "content-encoding": "gzip" } : {}),
    }, body: compressed ? gzipSync(body) : body });
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(observed.body.input, retained);
    assert.equal(observed.headers['content-encoding'], undefined);
  });
}

test("ordinary compressed GPT traffic preserves exact bytes", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    observed = { headers: request.headers, raw: Buffer.concat(chunks) };
    response.end('{}');
  });
  const proxy = createProxyServer({ chatGptBaseUrl: await listen(upstream), routerToken: ROUTER_TOKEN, logger: { info() {}, error() {} } });
  const url = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });
  const body = gzipSync('{ "model": "gpt-5.6-sol", "input": "hello" }');
  const response = await fetch(route(url), { method: "POST", headers: { "content-encoding": "gzip" }, body });
  await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(observed.raw, body);
  assert.equal(observed.headers['content-encoding'], 'gzip');
});

function wsRoute(proxyUrl, path = "/v1/responses") {
  return route(proxyUrl, path).replace(/^http/, "ws");
}

async function listenWsUpstream() {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const state = { urls: [], headers: [], messages: [], sockets: [] };
  server.on("upgrade", (request, socket, head) => {
    state.urls.push(request.url);
    state.headers.push(request.headers);
    wss.handleUpgrade(request, socket, head, (ws) => {
      state.sockets.push(ws);
      ws.on("message", (data) => state.messages.push(data.toString()));
    });
  });
  const url = await listen(server);
  return { server, wss, state, url };
}

function waitUntil(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("timed out"));
      }
    }, 10);
  });
}

function openClient(url, headers) {
  const client = new WebSocket(url, headers ? { headers } : undefined);
  const opened = Promise.race([
    once(client, "open"),
    once(client, "error").then(([error]) => { throw error; }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("websocket open timed out")), 2000)),
  ]).then(() => client);
  return { client, opened };
}

test("websocketTarget rewrites the Codex responses path onto chatgpt.com", () => {
  assert.equal(
    websocketTarget("https://chatgpt.com/backend-api/codex", "/v1/responses"),
    "wss://chatgpt.com/backend-api/codex/responses",
  );
  assert.equal(
    websocketTarget("http://127.0.0.1:9", "/v1/responses", "?session_id=abc"),
    "ws://127.0.0.1:9/responses?session_id=abc",
  );
});

test("requestModel reads nested Codex websocket envelopes", () => {
  assert.equal(requestModel({ model: "gpt-6-astra" }), "gpt-6-astra");
  assert.equal(requestModel({ payload: { model: "deepseek/deepseek-flash" } }), "deepseek/deepseek-flash");
  assert.equal(requestModel({ response: { model: "gpt-5.6-sol" } }), "gpt-5.6-sol");
  assert.equal(requestModel(null), undefined);
});

test("safeCloseCode never emits RFC-forbidden 1005/1006/1015", () => {
  assert.equal(safeCloseCode(1000), 1000);
  assert.equal(safeCloseCode(1008), 1008);
  assert.equal(safeCloseCode(1011), 1011);
  assert.equal(safeCloseCode(1005), 1000);
  assert.equal(safeCloseCode(1006), 1000);
  assert.equal(safeCloseCode(1015), 1000);
  assert.equal(safeCloseCode(undefined), 1000);
});

test("unauthorized websocket probes still get 426", async (t) => {
  const proxy = createProxyServer({
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { port } = proxy.address();
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    "GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\n"
    + "Connection: Upgrade\r\nUpgrade: websocket\r\n"
    + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  const [chunk] = await once(socket, "data");
  assert.match(chunk.toString(), /^HTTP\/1\.1 426 /);
  socket.destroy();
});

test("GPT websocket upgrades are proxied to chatgpt.com", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    for (const socket of upstream.state.sockets) socket.terminate();
    await close(proxy);
    await close(upstream.server);
  });

  const { client, opened } = openClient(wsRoute(proxyUrl), {
    authorization: "Bearer sk-test",
    originator: "codex-test",
  });
  t.after(() => client.terminate());
  await opened;
  await waitUntil(() => upstream.state.sockets.length >= 1);

  client.send(JSON.stringify({
    type: "response.create",
    model: "gpt-5.6-sol",
    input: [{ type: "message", role: "user", content: "hi" }],
  }));
  await waitUntil(() => upstream.state.messages.length >= 1);
  assert.equal(upstream.state.urls[0], "/responses");
  assert.equal(upstream.state.headers[0].authorization, "Bearer sk-test");
  assert.equal(upstream.state.headers[0].originator, "codex-test");
  assert.equal(JSON.parse(upstream.state.messages[0]).model, "gpt-5.6-sol");

  const replied = once(client, "message");
  upstream.state.sockets[0].send(JSON.stringify({ type: "response.created", id: "resp_1" }));
  const [reply] = await replied;
  assert.equal(JSON.parse(reply.toString()).id, "resp_1");
  client.terminate();
});

test("DeepSeek websocket attempts are closed so the client falls back to HTTP", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    await close(proxy);
    await close(upstream.server);
  });

  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  client.send(JSON.stringify({
    type: "response.create",
    model: "deepseek/deepseek-flash",
    input: [],
  }));
  const [code] = await once(client, "close");
  assert.equal(code, 1008);
  assert.equal(upstream.state.messages.length, 0);
});

test("GPT websocket rewrite strips foreign DeepSeek reasoning_text", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    for (const socket of upstream.state.sockets) socket.terminate();
    await close(proxy);
    await close(upstream.server);
  });

  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  client.send(JSON.stringify({
    type: "response.create",
    model: "gpt-6-astra",
    input: [
      { type: "reasoning", encrypted_content: "gpt-sealed", content: [{ type: "reasoning_text", text: "native" }] },
      { type: "reasoning", encrypted_content: null, content: [{ type: "reasoning_text", text: "foreign" }] },
      { type: "message", role: "user", content: "hi" },
    ],
  }));
  await waitUntil(() => upstream.state.messages.length >= 1);
  assert.deepEqual(JSON.parse(upstream.state.messages[0]).input, [
    { type: "reasoning", encrypted_content: "gpt-sealed", content: [{ type: "reasoning_text", text: "native" }] },
    { type: "message", role: "user", content: "hi" },
  ]);
});

test("malformed upgrade request lines do not kill the router", async (t) => {
  const proxy = createProxyServer({
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { port } = proxy.address();
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    "GET //[/x HTTP/1.1\r\nHost: 127.0.0.1\r\n"
    + "Connection: Upgrade\r\nUpgrade: websocket\r\n"
    + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  const [chunk] = await once(socket, "data");
  assert.match(chunk.toString(), /^HTTP\/1\.1 400 /);
  socket.destroy();
  const health = await fetch(`${proxyUrl}/${ROUTER_TOKEN}/health`);
  assert.equal(health.status, 200);
});

test("server.close finishes while an idle proxied websocket is open", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(upstream.server); });
  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => { try { client.terminate(); } catch { /* closed with the server */ } });
  await opened;
  await waitUntil(() => upstream.state.sockets.length >= 1);
  const finished = Promise.race([
    close(proxy),
    new Promise((_, reject) => setTimeout(() => reject(new Error("server.close hung")), 1500)),
  ]);
  await finished;
});

test("upstream close 1005 still closes the Codex client", async (t) => {
  const fake = {
    binaryType: "arraybuffer",
    send() {},
    close() {},
    terminate() {},
    addEventListener(type, fn) {
      this.listeners ??= {};
      (this.listeners[type] ??= []).push(fn);
    },
    emit(type, event) {
      for (const fn of this.listeners?.[type] ?? []) fn(event);
    },
  };
  const proxy = createProxyServer({
    chatGptBaseUrl: "http://127.0.0.1:9",
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
    openWebSocket() {
      queueMicrotask(() => fake.emit("open", {}));
      return fake;
    },
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  const closed = once(client, "close");
  fake.emit("close", { code: 1005, reason: "" });
  const [code] = await Promise.race([
    closed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("client did not close")), 1000)),
  ]);
  assert.equal(code, 1000);
});

test("second websocket turn still strips foreign reasoning and rejects DeepSeek", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    for (const socket of upstream.state.sockets) socket.terminate();
    await close(proxy);
    await close(upstream.server);
  });
  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  client.send(JSON.stringify({
    type: "response.create",
    model: "gpt-6-astra",
    input: [{ type: "message", role: "user", content: "one" }],
  }));
  await waitUntil(() => upstream.state.messages.length >= 1);
  client.send(JSON.stringify({
    type: "response.create",
    model: "gpt-6-astra",
    input: [
      { type: "reasoning", encrypted_content: null, content: [{ type: "reasoning_text", text: "foreign" }] },
      { type: "message", role: "user", content: "two" },
    ],
  }));
  await waitUntil(() => upstream.state.messages.length >= 2);
  assert.deepEqual(JSON.parse(upstream.state.messages[1]).input, [
    { type: "message", role: "user", content: "two" },
  ]);
  client.send(JSON.stringify({
    type: "response.create",
    model: "deepseek/deepseek-flash",
    input: [{ type: "message", role: "user", content: "three" }],
  }));
  const [code] = await once(client, "close");
  assert.equal(code, 1008);
  assert.equal(upstream.state.messages.length, 2);
});

test("upstream connect refusal closes the Codex websocket with 1011", async (t) => {
  const proxy = createProxyServer({
    chatGptBaseUrl: "http://127.0.0.1:1",
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  const [code] = await Promise.race([
    once(client, "close"),
    new Promise((_, reject) => setTimeout(() => reject(new Error("client did not close after refused upstream")), 2000)),
  ]);
  assert.equal(code, 1011);
});

// ---------------------------------------------------------------------------
// Account pool
// ---------------------------------------------------------------------------

function jwtToken(payload) {
  return `header.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.sig`;
}

function pooledTokens({ accountId, email, exp }) {
  return {
    accessToken: jwtToken({ exp: exp ?? Math.floor(Date.now() / 1000) + 7200, account: accountId }),
    refreshToken: `refresh-${accountId}`,
    idToken: jwtToken({ email, "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
  };
}

function makePool(t, specs) {
  const dir = mkdtempSync(join(tmpdir(), "dscodex-proxy-pool-"));
  const pool = createAccountPool({
    file: join(dir, "accounts.dat"),
    keyFile: join(dir, "config.json"),
    keyProvider: () => Buffer.alloc(32, 3),
    logger: { info() {}, error() {} },
  });
  for (const spec of specs) pool.add(spec);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return pool;
}

async function startPair(t, { upstreamHandler, pool }) {
  const upstream = http.createServer(upstreamHandler);
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    chatGptBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
    accountPool: pool,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });
  return { proxyUrl, upstreamUrl };
}

const POOL_BODY = JSON.stringify({
  model: "gpt-6.1-sol",
  stream: true,
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
});

test("pool: replaces the caller's identity with the pooled account", async (t) => {
  const observed = [];
  const pool = makePool(t, [
    { label: "main", tokens: pooledTokens({ accountId: "acct-main", email: "main@example.com" }) },
  ]);
  const { proxyUrl } = await startPair(t, {
    pool,
    upstreamHandler: (request, response) => {
      observed.push({ authorization: request.headers.authorization, account: request.headers["chatgpt-account-id"] });
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("event: response.completed\ndata: {}\n\n");
    },
  });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer caller-own-login",
      "chatgpt-account-id": "acct-caller",
    },
    body: POOL_BODY,
  });

  assert.equal(response.status, 200);
  assert.equal(observed.length, 1);
  assert.notEqual(observed[0].authorization, "Bearer caller-own-login");
  assert.match(observed[0].authorization, /^Bearer header\./);
  assert.equal(observed[0].account, "acct-main");
});

test("pool: retries on the next account after a 429", async (t) => {
  const seen = [];
  const pool = makePool(t, [
    { label: "main", tokens: pooledTokens({ accountId: "acct-main", email: "main@example.com" }) },
    { label: "backup", tokens: pooledTokens({ accountId: "acct-backup", email: "backup@example.com" }) },
  ]);
  const { proxyUrl } = await startPair(t, {
    pool,
    upstreamHandler: (request, response) => {
      seen.push(request.headers["chatgpt-account-id"]);
      request.resume();
      if (seen.length === 1) {
        response.writeHead(429, { "content-type": "application/json", "retry-after": "120" });
        response.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("event: response.completed\ndata: {}\n\n");
    },
  });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: POOL_BODY,
  });

  assert.equal(response.status, 200);
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1], "the retry must land on a different account");
  const cooled = pool.status().accounts.find((entry) => entry.cooldownSeconds > 0);
  assert.ok(cooled, "the rejected account is cooling down");
  assert.ok(cooled.cooldownSeconds >= 100, "retry-after is honoured");
});

test("pool: returns 503 once every pooled account has been rejected", async (t) => {
  const pool = makePool(t, [
    { label: "a", tokens: pooledTokens({ accountId: "acct-a", email: "a@example.com" }) },
    { label: "b", tokens: pooledTokens({ accountId: "acct-b", email: "b@example.com" }) },
  ]);
  const { proxyUrl } = await startPair(t, {
    pool,
    upstreamHandler: (request, response) => {
      request.resume();
      response.writeHead(429, { "content-type": "application/json" });
      response.end("{}");
    },
  });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: POOL_BODY,
  });

  assert.equal(response.status, 503);
  assert.match((await response.json()).error.message, /no available ChatGPT account/i);
});

test("pool: an empty pool keeps forwarding the caller's own Codex login", async (t) => {
  const observed = [];
  const pool = makePool(t, []);
  const { proxyUrl } = await startPair(t, {
    pool,
    upstreamHandler: (request, response) => {
      observed.push({ authorization: request.headers.authorization, account: request.headers["chatgpt-account-id"] });
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("event: response.completed\ndata: {}\n\n");
    },
  });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer caller-own-login",
      "chatgpt-account-id": "acct-caller",
    },
    body: POOL_BODY,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(observed[0], { authorization: "Bearer caller-own-login", account: "acct-caller" });
});

test("pool: keeps a thread on one account and exposes the pool in /health", async (t) => {
  const seen = [];
  const pool = makePool(t, [
    { label: "a", tokens: pooledTokens({ accountId: "acct-a", email: "a@example.com" }) },
    { label: "b", tokens: pooledTokens({ accountId: "acct-b", email: "b@example.com" }) },
  ]);
  const { proxyUrl } = await startPair(t, {
    pool,
    upstreamHandler: (request, response) => {
      seen.push(request.headers["chatgpt-account-id"]);
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("event: response.completed\ndata: {}\n\n");
    },
  });

  for (let turn = 0; turn < 3; turn += 1) {
    await fetch(route(proxyUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "thread-id": "thread-abc" },
      body: POOL_BODY,
    });
  }

  assert.equal(seen.length, 3);
  assert.equal(new Set(seen).size, 1, "one thread must stay on one account for prompt-cache parity");

  const health = await fetch(`${proxyUrl}/${ROUTER_TOKEN}/health`).then((response) => response.json());
  assert.equal(health.accounts.count, 2);
});

test("pool: retries elsewhere when the account does not serve the model", async (t) => {
  const seen = [];
  const pool = makePool(t, [
    { label: "free", tokens: pooledTokens({ accountId: "acct-free", email: "free@example.com" }) },
    { label: "plus", tokens: pooledTokens({ accountId: "acct-plus", email: "plus@example.com" }) },
  ]);
  const { proxyUrl } = await startPair(t, {
    pool,
    upstreamHandler: (request, response) => {
      const account = request.headers["chatgpt-account-id"];
      seen.push(account);
      request.resume();
      if (account === "acct-free") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({
          detail: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
          error: { code: "model_not_found" },
        }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("event: response.completed\ndata: {}\n\n");
    },
  });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: POOL_BODY,
  });

  assert.equal(response.status, 200, "the turn must survive on the capable account");
  assert.deepEqual(seen, ["acct-free", "acct-plus"]);
  const free = pool.list().find((account) => account.label === "free");
  assert.ok(free.unsupportedModels["gpt-6.1-sol"], "the rejection is remembered");
  assert.equal(
    pool.acquire({ model: "gpt-6.1-sol" }).account.label,
    "plus",
    "later Sol turns skip the free account entirely",
  );
});

test("pool: a 400 that is not about the model is returned unchanged", async (t) => {
  const seen = [];
  const pool = makePool(t, [
    { label: "a", tokens: pooledTokens({ accountId: "acct-a", email: "a@example.com" }) },
    { label: "b", tokens: pooledTokens({ accountId: "acct-b", email: "b@example.com" }) },
  ]);
  const { proxyUrl } = await startPair(t, {
    pool,
    upstreamHandler: (request, response) => {
      seen.push(request.headers["chatgpt-account-id"]);
      request.resume();
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ detail: "Store must be set to false" }));
    },
  });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: POOL_BODY,
  });

  assert.equal(response.status, 400);
  assert.match(await response.text(), /Store must be set to false/);
  assert.equal(seen.length, 1, "a malformed body must not burn the whole pool");
});
