import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAccountPool,
  decodeJwtPayload,
  extractAccountId,
  extractEmail,
  parseQuota,
  tokenExp,
} from "../src/accounts.mjs";

const KEY = () => Buffer.alloc(32, 7);
const QUIET = { info() {}, error() {} };

function jwt(payload) {
  return `header.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.sig`;
}

function accountTokens({
  exp = Math.floor(Date.now() / 1000) + 3600,
  email = "main@example.com",
  accountId = "acct-main",
} = {}) {
  return {
    accessToken: jwt({ exp }),
    refreshToken: `refresh-${accountId}`,
    idToken: jwt({ email, "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
  };
}

function makePool(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dscodex-accounts-"));
  const pool = createAccountPool({
    file: join(dir, "accounts.dat"),
    keyFile: join(dir, "config.json"),
    keyProvider: KEY,
    logger: QUIET,
    ...overrides,
  });
  return { pool, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("decodes Codex JWT claims used for routing metadata", () => {
  const idToken = jwt({
    email: "someone@example.com",
    sub: "sub-1",
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-42" },
  });
  assert.equal(extractAccountId(idToken), "acct-42");
  assert.equal(extractEmail(idToken), "someone@example.com");
  assert.equal(tokenExp(jwt({ exp: 1_900_000_000 })), 1_900_000_000);
  assert.equal(decodeJwtPayload("not-a-jwt"), null);
  assert.equal(extractAccountId(""), "");
});

test("falls back to sub when the auth claim carries no account id", () => {
  const idToken = jwt({ sub: "sub-9", email: "x@y.z" });
  assert.equal(extractAccountId(idToken), "sub-9");
});

test("parses the 5h and weekly windows from the usage payload", () => {
  const quota = parseQuota({
    plan_type: "plus",
    rate_limit: {
      primary_window: { used_percent: 87.5, reset_at: 1_900_000_000, limit_window_seconds: 18_000 },
      secondary_window: { used_percent: 12 },
    },
  });
  assert.equal(quota.planType, "plus");
  assert.equal(quota.usedPercent, 87.5);
  assert.equal(quota.weeklyPercent, 12);
  assert.equal(quota.windowSeconds, 18_000);
  assert.equal(quota.exhausted, false);
  assert.equal(parseQuota({ rate_limit: { primary_window: { used_percent: 100 } } }).exhausted, true);
  assert.equal(parseQuota(null).usedPercent, null);
});

test("persists accounts encrypted and re-reads them with the same master key", (t) => {
  const { pool, dir, cleanup } = makePool();
  t.after(cleanup);
  pool.add({ label: "main", tokens: accountTokens() });

  const raw = readFileSync(join(dir, "accounts.dat"), "utf8");
  assert.equal(raw.includes("refresh-acct-main"), false, "refresh token must not be stored in plaintext");
  assert.equal(JSON.parse(raw).v, 1);

  const reopened = createAccountPool({
    file: join(dir, "accounts.dat"),
    keyFile: join(dir, "config.json"),
    keyProvider: KEY,
    logger: QUIET,
  });
  const accounts = reopened.list();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].email, "main@example.com");
  assert.equal(accounts[0].accountId, "acct-main");
  assert.equal(accounts[0].refreshToken, "refresh-acct-main");
});

test("refuses to read a vault sealed with a different master key", (t) => {
  const { pool, dir, cleanup } = makePool();
  t.after(cleanup);
  pool.add({ label: "main", tokens: accountTokens() });

  const wrongKey = createAccountPool({
    file: join(dir, "accounts.dat"),
    keyFile: join(dir, "config.json"),
    keyProvider: () => Buffer.alloc(32, 9),
    logger: QUIET,
  });
  assert.throws(() => wrongKey.list(), /Could not read DSCodex accounts/);
});

test("re-adding the same ChatGPT account updates it instead of duplicating", (t) => {
  const { pool, cleanup } = makePool();
  t.after(cleanup);
  const first = pool.add({ label: "main", tokens: accountTokens() });
  const refreshed = accountTokens({ email: "main@example.com", accountId: "acct-main" });
  refreshed.refreshToken = "refresh-rotated";
  const second = pool.add({ tokens: refreshed });

  assert.equal(pool.size, 1);
  assert.equal(second.id, first.id);
  assert.equal(pool.list()[0].refreshToken, "refresh-rotated");
});

test("remove and setActive keep the active pointer consistent", (t) => {
  const { pool, cleanup } = makePool();
  t.after(cleanup);
  const a = pool.add({ label: "a", tokens: accountTokens({ accountId: "acct-a", email: "a@x.y" }) });
  const b = pool.add({ label: "b", tokens: accountTokens({ accountId: "acct-b", email: "b@x.y" }) });

  assert.equal(pool.status().activeId, a.id);
  pool.setActive(b.id);
  assert.equal(pool.status().activeId, b.id);
  pool.remove(b.id);
  assert.equal(pool.status().activeId, a.id);
  assert.equal(pool.size, 1);
});

test("spreads requests least-recently-used first and keeps a thread sticky", (t) => {
  let clock = 1_000_000;
  const { pool, cleanup } = makePool({ now: () => clock });
  t.after(cleanup);
  const a = pool.add({ label: "a", tokens: accountTokens({ accountId: "acct-a", email: "a@x.y" }) });
  const b = pool.add({ label: "b", tokens: accountTokens({ accountId: "acct-b", email: "b@x.y" }) });

  const first = pool.acquire();
  assert.equal(first.account.id, a.id, "both are unused, first inserted wins");
  clock += 1000;
  const second = pool.acquire();
  assert.equal(second.account.id, b.id, "the other account is now less recently used");

  clock += 1000;
  const stickyOne = pool.acquire({ stickyKey: "thread-1" });
  const stickyId = stickyOne.account.id;
  clock += 1000;
  const stickyTwo = pool.acquire({ stickyKey: "thread-1" });
  assert.equal(stickyTwo.account.id, stickyId, "a thread keeps its account");
});

test("skips accounts in cooldown, disabled, signed-out, or out of quota", (t) => {
  let clock = 2_000_000;
  const { pool, cleanup } = makePool({ now: () => clock });
  t.after(cleanup);
  const a = pool.add({ label: "a", tokens: accountTokens({ accountId: "acct-a", email: "a@x.y" }) });
  const b = pool.add({ label: "b", tokens: accountTokens({ accountId: "acct-b", email: "b@x.y" }) });

  pool.markCooldown(a.id, 60, "HTTP 429");
  assert.equal(pool.acquire().account.id, b.id);
  clock += 61_000;
  const rotated = pool.acquire();
  assert.ok([a.id, b.id].includes(rotated.account.id), "cooldown expired and the account is usable again");

  pool.markNeedsLogin(b.id, "invalid_grant");
  assert.equal(pool.acquire().account.id, a.id);

  b.needsLogin = false;
  b.quota = { usedPercent: 100, exhausted: true, resetAt: Math.floor(clock / 1000) + 3600 };
  assert.equal(pool.acquire().account.id, a.id, "an exhausted window is skipped until it resets");

  pool.list()[0].enabled = false;
  assert.equal(pool.acquire(), null, "nothing usable left");
});

test("a cooldown releases the thread's sticky assignment", (t) => {
  let clock = 3_000_000;
  const { pool, cleanup } = makePool({ now: () => clock });
  t.after(cleanup);
  const a = pool.add({ label: "a", tokens: accountTokens({ accountId: "acct-a", email: "a@x.y" }) });
  pool.add({ label: "b", tokens: accountTokens({ accountId: "acct-b", email: "b@x.y" }) });

  const lease = pool.acquire({ stickyKey: "thread-9" });
  assert.equal(lease.account.id, a.id);
  pool.markCooldown(a.id, 30, "HTTP 429");
  clock += 1000;

  const after = pool.acquire({ stickyKey: "thread-9" });
  assert.notEqual(after.account.id, a.id, "the thread must move to a different account");
});

test("ensureFresh refreshes only near expiry and de-duplicates concurrent calls", async (t) => {
  let clock = 4_000_000;
  let refreshCalls = 0;
  const fetchImpl = async (url) => {
    refreshCalls += 1;
    assert.match(url, /\/oauth\/token$/);
    return new Response(JSON.stringify({
      access_token: jwt({ exp: Math.floor(clock / 1000) + 7200, email: "fresh@example.com" }),
      refresh_token: "refresh-new",
      id_token: jwt({ email: "fresh@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-a" } }),
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const { pool, cleanup } = makePool({ now: () => clock, fetchImpl });
  t.after(cleanup);
  const account = pool.add({
    label: "a",
    tokens: accountTokens({ accountId: "acct-a", exp: Math.floor(clock / 1000) + 7200 }),
  });

  await pool.ensureFresh(account);
  assert.equal(refreshCalls, 0, "a token valid for two hours is not refreshed");

  account.expiresAt = Math.floor(clock / 1000) + 30;
  await Promise.all([pool.ensureFresh(account), pool.ensureFresh(account), pool.ensureFresh(account)]);
  assert.equal(refreshCalls, 1, "parallel requests share one refresh");
  assert.equal(account.refreshToken, "refresh-new");
  assert.ok(account.expiresAt * 1000 - clock > 3_600_000);
});

test("a rejected refresh marks the account as needing a new sign-in", async (t) => {
  const fetchImpl = async () => new Response(
    JSON.stringify({ error: "invalid_grant" }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
  const { pool, cleanup } = makePool({ fetchImpl });
  t.after(cleanup);
  const account = pool.add({ label: "a", tokens: accountTokens({ accountId: "acct-a" }) });
  account.expiresAt = 1;

  await assert.rejects(() => pool.ensureFresh(account), /Token refresh failed/);
  assert.equal(account.needsLogin, true);
  assert.equal(pool.acquire(), null);
});

test("refreshQuota records the window and caches it until ttl expires", async (t) => {
  let clock = 5_000_000;
  let probes = 0;
  const fetchImpl = async (url) => {
    probes += 1;
    assert.match(url, /\/wham\/usage$/);
    return new Response(JSON.stringify({
      plan_type: "plus",
      rate_limit: { primary_window: { used_percent: 33, reset_at: Math.floor(clock / 1000) + 1800 } },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const { pool, cleanup } = makePool({ now: () => clock, fetchImpl });
  t.after(cleanup);
  const account = pool.add({ label: "a", tokens: accountTokens({ accountId: "acct-a" }) });

  const quota = await pool.refreshQuota(account);
  assert.equal(quota.usedPercent, 33);
  assert.equal(quota.planType, "plus");

  await pool.refreshQuota(account);
  assert.equal(probes, 1, "a fresh probe is reused inside the ttl");

  clock += 61_000;
  await pool.refreshQuota(account);
  assert.equal(probes, 2);
});

test("status reports availability without leaking tokens", (t) => {
  const { pool, cleanup } = makePool();
  t.after(cleanup);
  pool.add({ label: "main", tokens: accountTokens() });
  const status = pool.status();
  assert.equal(status.count, 1);
  assert.equal(status.accounts[0].available, true);
  assert.equal(JSON.stringify(status).includes("refresh-"), false);
  assert.equal(JSON.stringify(status).includes("eyJ"), false);
});

test("an empty pool reports zero accounts and a missing file stays untouched", (t) => {
  const { pool, dir, cleanup } = makePool();
  t.after(cleanup);
  assert.equal(pool.size, 0);
  assert.equal(pool.acquire(), null);
  assert.equal(existsSync(join(dir, "accounts.dat")), false);
});

test("an account that rejected a model is skipped for that model until the ttl expires", (t) => {
  let clock = 6_000_000;
  const { pool, cleanup } = makePool({ now: () => clock });
  t.after(cleanup);
  const a = pool.add({ label: "a", tokens: accountTokens({ accountId: "acct-a", email: "a@x.y" }) });

  pool.markUnsupportedModel(a.id, "gpt-6.1-sol");
  assert.equal(pool.acquire({ model: "gpt-6.1-sol" }), null, "no account can serve that model");
  assert.equal(pool.acquire({ model: "gpt-6-luna" }).account.id, a.id, "other models are unaffected");

  clock += 25 * 60 * 60 * 1000;
  assert.equal(
    pool.acquire({ model: "gpt-6.1-sol" }).account.id,
    a.id,
    "the rejection expires so a plan upgrade recovers on its own",
  );
});

test("model rejections persist across a reload", (t) => {
  const { pool, dir, cleanup } = makePool();
  t.after(cleanup);
  const a = pool.add({ label: "a", tokens: accountTokens({ accountId: "acct-a", email: "a@x.y" }) });
  pool.markUnsupportedModel(a.id, "gpt-6.1-sol");

  const reopened = createAccountPool({
    file: join(dir, "accounts.dat"),
    keyFile: join(dir, "config.json"),
    keyProvider: KEY,
    logger: QUIET,
  });
  assert.equal(reopened.acquire({ model: "gpt-6.1-sol" }), null);
});
