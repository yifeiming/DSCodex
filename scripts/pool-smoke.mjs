#!/usr/bin/env node
// Manual smoke test for the account pool. Starts a throwaway router on a random
// port (never touching config.toml) and sends one real request upstream, so it
// proves that a pooled account — not the caller's auth.json — served the turn.
//
//   node scripts/pool-smoke.mjs [model]
//
// Costs one request of that account's plan allowance. Defaults to gpt-6-luna.

import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createProxyServer } from "../src/proxy.mjs";
import { createAccountPool } from "../src/accounts.mjs";
import { pathsFor, resolveCodexHome } from "../src/constants.mjs";

const model = process.argv[2] ?? "gpt-6-luna";
const paths = pathsFor(resolveCodexHome());
const routerToken = randomBytes(32).toString("base64url");
const logger = {
  info: (message) => console.log(`[proxy] ${message}`),
  error: (message) => console.error(`[proxy] ${message}`),
};

const pool = createAccountPool({ file: paths.accountsFile, keyFile: paths.keyFile, logger });
const status = pool.status();
if (!status.count) {
  console.error(`No pooled accounts in ${paths.accountsFile}. Run: node src/cli.mjs accounts login --label main`);
  process.exit(1);
}
console.log(`pool: ${status.count} account(s) -> ${status.accounts.map((entry) => entry.label).join(", ")}`);

const server = createProxyServer({
  models: [],
  logger,
  routerToken,
  accountPool: pool,
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address();

const body = {
  model,
  stream: true,
  // The ChatGPT backend rejects stored responses for OAuth traffic.
  store: false,
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Reply with the single word: ok" }] }],
};

// A deliberately wrong caller identity: if the pool works, upstream must see the
// pooled account instead, which the router logs as "[<label>]".
const response = await fetch(`http://127.0.0.1:${port}/${routerToken}/v1/responses`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "text/event-stream",
    authorization: "Bearer caller-own-login",
    "chatgpt-account-id": "acct-caller",
    "thread-id": `smoke-${Date.now()}`,
  },
  body: JSON.stringify(body),
});

const text = await response.text();
let delta = "";
for (const line of text.split("\n")) {
  if (line.includes('"response.output_text.delta"')) {
    delta += JSON.parse(line.replace(/^data:\s*/, "")).delta ?? "";
  }
}
console.log(`status: ${response.status}`);
console.log(`text:   ${delta.trim().slice(0, 120) || "(no text)"}`);
if (!response.ok) console.log(`body:   ${text.slice(0, 400)}`);
console.log(`after:  ${JSON.stringify(pool.status().accounts.map((entry) => ({
  label: entry.label,
  available: entry.available,
  cooldownSeconds: entry.cooldownSeconds,
  usedPercent: entry.usedPercent,
})))}`);

server.close();
await once(server, "close");
process.exit(response.ok ? 0 : 1);
