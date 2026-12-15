import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { readSecretField, writeSecretField } from "./keys.mjs";
import { OAUTH_CLIENT_ID, OAUTH_ISSUER, USAGE_URL } from "./constants.mjs";

const MASTER_KEY_FIELD = "accounts_master_key";
const FILE_VERSION = 1;
const DEFAULT_STICKY_TTL_MS = 30 * 60_000;
const DEFAULT_QUOTA_TTL_MS = 60_000;
const DEFAULT_REFRESH_SKEW_MS = 5 * 60_000;
// A model the account rejected is retried after this long, so a plan upgrade is
// picked up without the user having to clear state by hand.
const UNSUPPORTED_MODEL_TTL_MS = 24 * 60 * 60_000;

// ---------------------------------------------------------------------------
// Token helpers. These read the JWT payload without verifying the signature:
// the token is never trusted for authorization here, only for routing metadata
// (expiry, account id, email) that the upstream re-checks anyway.
// ---------------------------------------------------------------------------

export function decodeJwtPayload(token) {
  if (typeof token !== "string") return null;
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function extractAccountId(idToken) {
  const payload = decodeJwtPayload(idToken);
  if (!payload) return "";
  const auth = payload["https://api.openai.com/auth"];
  if (auth && typeof auth === "object") {
    const id = auth.chatgpt_account_id ?? auth.account_id;
    if (typeof id === "string" && id) return id;
  }
  return typeof payload.sub === "string" ? payload.sub : "";
}

export function extractEmail(idToken) {
  const payload = decodeJwtPayload(idToken);
  return typeof payload?.email === "string" ? payload.email : "";
}

export function tokenExp(token) {
  const payload = decodeJwtPayload(token);
  return typeof payload?.exp === "number" ? payload.exp : 0;
}

export function parseQuota(payload) {
  const window = payload?.rate_limit?.primary_window ?? null;
  const secondary = payload?.rate_limit?.secondary_window ?? null;
  const usedPercent = typeof window?.used_percent === "number" ? window.used_percent : null;
  return {
    planType: typeof payload?.plan_type === "string" ? payload.plan_type : null,
    usedPercent,
    weeklyPercent: typeof secondary?.used_percent === "number" ? secondary.used_percent : null,
    resetAt: typeof window?.reset_at === "number" ? window.reset_at : null,
    windowSeconds: typeof window?.limit_window_seconds === "number" ? window.limit_window_seconds : null,
    exhausted: usedPercent !== null && usedPercent >= 100,
  };
}

// ---------------------------------------------------------------------------
// Storage. The account list is sealed with AES-256-GCM; the 32-byte master key
// lives in the DSCodex config file under DPAPI (Windows) or plaintext elsewhere,
// matching how the DeepSeek key is already protected.
// ---------------------------------------------------------------------------

function seal(key, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    v: FILE_VERSION,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ct: ciphertext.toString("base64url"),
  };
}

function open(key, blob) {
  if (!blob || typeof blob !== "object" || blob.v !== FILE_VERSION) {
    throw new Error("Unsupported DSCodex accounts file format");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64url"));
  decipher.setAuthTag(Buffer.from(blob.tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(blob.ct, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function masterKeyFor(keyFile) {
  const existing = readSecretField(keyFile, MASTER_KEY_FIELD);
  if (existing) {
    const bytes = Buffer.from(existing, "base64url");
    if (bytes.length === 32) return bytes;
  }
  const fresh = randomBytes(32).toString("base64url");
  writeSecretField(keyFile, MASTER_KEY_FIELD, fresh);
  return Buffer.from(fresh, "base64url");
}

function emptyState() {
  return { version: FILE_VERSION, activeId: "", accounts: [] };
}

function normalizeAccount(raw) {
  return {
    id: String(raw.id ?? ""),
    label: String(raw.label ?? raw.email ?? raw.id ?? ""),
    enabled: raw.enabled !== false,
    accountId: String(raw.accountId ?? ""),
    email: String(raw.email ?? ""),
    accessToken: String(raw.accessToken ?? ""),
    refreshToken: String(raw.refreshToken ?? ""),
    idToken: String(raw.idToken ?? ""),
    expiresAt: Number(raw.expiresAt) || 0,
    cooldownUntil: Number(raw.cooldownUntil) || 0,
    needsLogin: raw.needsLogin === true,
    lastError: String(raw.lastError ?? ""),
    lastUsedAt: Number(raw.lastUsedAt) || 0,
    addedAt: Number(raw.addedAt) || 0,
    quota: raw.quota && typeof raw.quota === "object" ? raw.quota : null,
    // model -> timestamp of the rejection; see UNSUPPORTED_MODEL_TTL_MS
    unsupportedModels:
      raw.unsupportedModels && typeof raw.unsupportedModels === "object"
        ? raw.unsupportedModels
        : {},
  };
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

export function createAccountPool({
  file,
  keyFile,
  logger = console,
  now = () => Date.now(),
  fetchImpl = (...args) => fetch(...args),
  keyProvider,
  usageUrl = USAGE_URL,
  oauthIssuer = OAUTH_ISSUER,
  clientId = OAUTH_CLIENT_ID,
  stickyTtlMs = DEFAULT_STICKY_TTL_MS,
  quotaTtlMs = DEFAULT_QUOTA_TTL_MS,
  refreshSkewMs = DEFAULT_REFRESH_SKEW_MS,
} = {}) {
  let state = emptyState();
  let loaded = false;
  let keyBytes = null;
  let lastWriteMtime = 0;
  const sticky = new Map();
  const refreshing = new Map();

  function key() {
    if (keyProvider) return keyProvider();
    if (!keyBytes) keyBytes = masterKeyFor(keyFile);
    return keyBytes;
  }

  function load() {
    if (loaded) return state;
    loaded = true;
    if (!file || !existsSync(file)) return state;
    try {
      const sealed = JSON.parse(readFileSync(file, "utf8"));
      const parsed = JSON.parse(open(key(), sealed));
      const accounts = Array.isArray(parsed?.accounts) ? parsed.accounts.map(normalizeAccount) : [];
      state = {
        version: FILE_VERSION,
        activeId: typeof parsed?.activeId === "string" ? parsed.activeId : "",
        accounts: accounts.filter((account) => account.id),
      };
    } catch (error) {
      // A decryption failure means the master key no longer matches. Never
      // overwrite the file in that state: the user would silently lose the
      // refresh tokens and be forced to re-authenticate every account.
      throw new Error(
        `Could not read DSCodex accounts at ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return state;
  }

  function save() {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.dscodex-tmp-${process.pid}`;
    writeFileSync(temporary, `${JSON.stringify(seal(key(), JSON.stringify(state)))}\n`, { mode: 0o600 });
    renameSync(temporary, file);
    lastWriteMtime = mtimeOf(file);
  }

  function mtimeOf(path) {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  }

  // A long-running router must pick up `accounts login` without a restart, but a
  // reload throws away the in-memory LRU ring. Only an external write triggers
  // it: mtime is compared against the last write this process performed.
  function maybeReload() {
    if (!file) return;
    const mtime = mtimeOf(file);
    if (!mtime || mtime <= lastWriteMtime) return;
    loaded = false;
    try {
      load();
    } catch (error) {
      logger.error?.(`accounts: reload failed (${error instanceof Error ? error.message : String(error)})`);
    }
    lastWriteMtime = mtime;
  }

  function list() {
    load();
    return state.accounts;
  }

  function findById(id) {
    return list().find((account) => account.id === id) ?? null;
  }

  function add({ label = "", tokens = {}, accountId = "", email = "" } = {}) {
    load();
    const accessToken = String(tokens.accessToken ?? "").trim();
    const refreshToken = String(tokens.refreshToken ?? "").trim();
    const idToken = String(tokens.idToken ?? "").trim();
    if (!accessToken || !refreshToken) throw new Error("An account needs both access and refresh tokens");
    const resolvedAccountId = accountId || extractAccountId(idToken) || "";
    const resolvedEmail = email || extractEmail(idToken) || "";

    // Re-adding the same ChatGPT account must update it in place, otherwise a
    // repeat `add` leaves two entries competing for the same quota window.
    const existing = resolvedAccountId
      ? state.accounts.find((account) => account.accountId === resolvedAccountId)
      : null;
    if (existing) {
      existing.accessToken = accessToken;
      existing.refreshToken = refreshToken;
      existing.idToken = idToken || existing.idToken;
      existing.expiresAt = tokenExp(accessToken);
      existing.needsLogin = false;
      existing.cooldownUntil = 0;
      existing.lastError = "";
      if (label) existing.label = label;
      if (resolvedEmail) existing.email = resolvedEmail;
      save();
      return existing;
    }

    const account = normalizeAccount({
      id: `acc_${randomBytes(8).toString("hex")}`,
      label: label || resolvedEmail || "account",
      accountId: resolvedAccountId,
      email: resolvedEmail,
      accessToken,
      refreshToken,
      idToken,
      expiresAt: tokenExp(accessToken),
      addedAt: now(),
    });
    state.accounts.push(account);
    if (!state.activeId) state.activeId = account.id;
    save();
    return account;
  }

  function remove(id) {
    load();
    const index = state.accounts.findIndex((account) => account.id === id);
    if (index === -1) return false;
    state.accounts.splice(index, 1);
    if (state.activeId === id) state.activeId = state.accounts[0]?.id ?? "";
    for (const [stickyKey, entry] of sticky) {
      if (entry.id === id) sticky.delete(stickyKey);
    }
    save();
    return true;
  }

  function setActive(id) {
    load();
    if (id && !findById(id)) throw new Error(`Unknown account: ${id}`);
    state.activeId = id;
    save();
    return state.activeId;
  }

  function isAvailable(account, at, model) {
    if (!account.enabled) return false;
    if (account.needsLogin) return false;
    if (account.cooldownUntil > at) return false;
    if (model) {
      // A free-tier account answers 400 model_not_found for anything above Luna.
      // Routing it a Sol turn would surface a hard error to the user, so the
      // account steps aside for that model instead of being retried blindly.
      const rejectedAt = Number(account.unsupportedModels?.[model]) || 0;
      if (rejectedAt && at - rejectedAt < UNSUPPORTED_MODEL_TTL_MS) return false;
    }
    if (account.quota?.exhausted === true) {
      const resetAt = Number(account.quota.resetAt) || 0;
      const resetMs = resetAt > 1e12 ? resetAt : resetAt * 1000;
      if (!resetMs || resetMs > at) return false;
    }
    return true;
  }

  function leaseFor(account, stickyKey) {
    account.lastUsedAt = now();
    if (stickyKey) sticky.set(stickyKey, { id: account.id, at: now() });
    return {
      account,
      release() {
        if (stickyKey && sticky.get(stickyKey)?.id === account.id) sticky.delete(stickyKey);
      },
    };
  }

  function pruneSticky(at) {
    for (const [stickyKey, entry] of sticky) {
      if (at - entry.at >= stickyTtlMs) sticky.delete(stickyKey);
    }
  }

  // Selects the account for one request. Ordering is least-recently-used first
  // so traffic spreads across the pool, with the healthier quota window as the
  // tie-breaker. Returns null when every account is cooling down or needs login.
  function acquire({ stickyKey = "", exclude = new Set(), model = "", preferredId = "" } = {}) {
    maybeReload();
    load();
    const at = now();
    pruneSticky(at);

    // A model slug carrying an account selector (`gpt-6.1-sol#2`) pins the turn
    // to exactly that account. No fallback on purpose: quietly serving another
    // account would make the numbered picker in the Codex model list a lie.
    if (preferredId) {
      const pinned = findById(preferredId);
      if (!pinned || exclude.has(pinned.id) || !isAvailable(pinned, at, model)) return null;
      return leaseFor(pinned, stickyKey);
    }

    if (stickyKey) {
      const entry = sticky.get(stickyKey);
      if (entry && !exclude.has(entry.id)) {
        const account = findById(entry.id);
        if (account && isAvailable(account, at, model)) return leaseFor(account, stickyKey);
        sticky.delete(stickyKey);
      }
    }

    let best = null;
    for (const account of state.accounts) {
      if (exclude.has(account.id) || !isAvailable(account, at, model)) continue;
      if (!best) {
        best = account;
        continue;
      }
      const byUsage = account.lastUsedAt - best.lastUsedAt;
      if (byUsage < 0) {
        best = account;
      } else if (byUsage === 0) {
        const bestPercent = best.quota?.usedPercent ?? -1;
        const accountPercent = account.quota?.usedPercent ?? -1;
        if (accountPercent >= 0 && (bestPercent < 0 || accountPercent < bestPercent)) best = account;
      }
    }
    return best ? leaseFor(best, stickyKey) : null;
  }

  function markCooldown(id, seconds, reason = "") {
    load();
    const account = findById(id);
    if (!account) return;
    const delay = Math.max(0, Number(seconds) || 0);
    account.cooldownUntil = now() + delay * 1000;
    account.lastError = reason;
    for (const [stickyKey, entry] of sticky) {
      if (entry.id === id) sticky.delete(stickyKey);
    }
    save();
    logger.info?.(`accounts: ${account.label} cooling down for ${delay}s (${reason || "upstream rejection"})`);
  }

  function markHealthy(id) {
    load();
    const account = findById(id);
    if (!account) return;
    if (account.cooldownUntil || account.lastError) {
      account.cooldownUntil = 0;
      account.lastError = "";
      save();
    }
  }

  function markNeedsLogin(id, reason) {
    load();
    const account = findById(id);
    if (!account) return;
    account.needsLogin = true;
    account.lastError = reason;
    save();
  }

  // Records that this account cannot serve `model`. Entries expire on their own so
  // a later plan upgrade needs no manual cleanup.
  function markUnsupportedModel(id, model) {
    if (!model) return;
    load();
    const account = findById(id);
    if (!account) return;
    account.unsupportedModels = { ...(account.unsupportedModels ?? {}), [model]: now() };
    save();
    logger.info?.(`accounts: ${account.label} does not serve ${model}; it will be skipped for that model`);
  }

  async function refreshAccessToken(account) {
    if (!account.refreshToken) throw new Error("Account has no refresh token");
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: account.refreshToken,
    });
    const response = await fetchImpl(`${oauthIssuer}/oauth/token`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "codex-cli",
      },
      body,
    });
    const text = await response.text();
    if (!response.ok) {
      if (response.status === 400 || response.status === 401 || /invalid_grant/.test(text)) {
        markNeedsLogin(account.id, `refresh rejected (HTTP ${response.status}); sign in again`);
      }
      throw new Error(`Token refresh failed: HTTP ${response.status}`);
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error("Token refresh returned an invalid JSON payload");
    }
    if (typeof payload?.access_token !== "string" || !payload.access_token) {
      throw new Error("Token refresh returned no access_token");
    }
    account.accessToken = payload.access_token;
    if (typeof payload.refresh_token === "string" && payload.refresh_token) {
      account.refreshToken = payload.refresh_token;
    }
    if (typeof payload.id_token === "string" && payload.id_token) {
      account.idToken = payload.id_token;
      const accountId = extractAccountId(account.idToken);
      if (accountId) account.accountId = accountId;
      const email = extractEmail(account.idToken);
      if (email) account.email = email;
    }
    account.expiresAt = tokenExp(account.accessToken) || Math.floor(now() / 1000) + 3600;
    account.needsLogin = false;
    save();
    return account;
  }

  // Serialized per account: a burst of parallel requests must not fan out into
  // multiple refresh calls, which the issuer would treat as refresh-token reuse.
  async function ensureFresh(account, { force = false } = {}) {
    if (!account || !account.accessToken) return account;
    const expiresAtMs = (account.expiresAt || tokenExp(account.accessToken)) * 1000;
    if (!force && expiresAtMs && expiresAtMs - now() > refreshSkewMs) return account;
    if (!account.refreshToken) return account;
    const inflight = refreshing.get(account.id);
    if (inflight) return inflight;
    const task = refreshAccessToken(account).finally(() => refreshing.delete(account.id));
    refreshing.set(account.id, task);
    return task;
  }

  async function refreshQuota(account, { force = false } = {}) {
    if (!account?.accessToken) return null;
    if (!force && account.quota?.checkedAt && now() - account.quota.checkedAt < quotaTtlMs) {
      return account.quota;
    }
    try {
      const response = await fetchImpl(usageUrl, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${account.accessToken}`,
          "user-agent": "codex-cli",
          ...(account.accountId ? { "chatgpt-account-id": account.accountId } : {}),
        },
      });
      if (!response.ok) {
        account.lastError = `usage probe HTTP ${response.status}`;
        return null;
      }
      const quota = parseQuota(await response.json());
      account.quota = { ...quota, checkedAt: now() };
      save();
      return account.quota;
    } catch (error) {
      account.lastError = `usage probe failed: ${error instanceof Error ? error.message : String(error)}`;
      return null;
    }
  }

  function status() {
    maybeReload();
    load();
    const at = now();
    return {
      count: state.accounts.length,
      activeId: state.activeId,
      accounts: state.accounts.map((account) => ({
        id: account.id,
        label: account.label,
        email: account.email,
        enabled: account.enabled,
        available: isAvailable(account, at),
        cooldownSeconds: Math.max(0, Math.ceil((account.cooldownUntil - at) / 1000)),
        needsLogin: account.needsLogin,
        usedPercent: account.quota?.usedPercent ?? null,
        weeklyPercent: account.quota?.weeklyPercent ?? null,
        planType: account.quota?.planType ?? null,
        resetAt: account.quota?.resetAt ?? null,
        lastError: account.lastError || "",
      })),
    };
  }

  return {
    file,
    load,
    save,
    list,
    findById,
    add,
    remove,
    setActive,
    acquire,
    markCooldown,
    markHealthy,
    markNeedsLogin,
    markUnsupportedModel,
    ensureFresh,
    refreshQuota,
    status,
    get size() {
      return list().length;
    },
  };
}
