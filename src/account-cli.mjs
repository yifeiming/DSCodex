import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { once } from "node:events";
import { createAccountPool, extractAccountId, extractEmail } from "./accounts.mjs";
import { OAUTH_CLIENT_ID, OAUTH_ISSUER } from "./constants.mjs";

// Mirrors the official CLI: it walks a small port range and advertises the port
// it actually bound, because the issuer validates redirect_uri against the
// authorize request rather than against a single fixed port.
const OAUTH_CALLBACK_PORTS = [1455, 1456, 1457, 1458, 1459, 1460];
const OAUTH_CALLBACK_PATH = "/auth/callback";
// api.connectors.* is required as of Codex CLI 0.16x; omitting it makes the
// authorize page fail with missing_required_parameter before the user can log in.
const OAUTH_SCOPE = "openid profile email offline_access api.connectors.read api.connectors.invoke";
const OAUTH_ORIGINATOR = "codex_cli_rs";
const LOGIN_TIMEOUT_MS = 5 * 60_000;

function openBrowser(url) {
  // On Windows, cmd.exe treats `&` in the OAuth authorize URL as a command
  // separator. The URL has no literal spaces (scope spaces are encoded as `+`),
  // so Node's spawn() does not quote it and the browser only receives
  // `?response_type=code` -- which makes the issuer fail with
  // missing_required_parameter. Build the command line ourselves with the URL
  // quoted, and let spawn() pass it verbatim instead of re-quoting.
  const launch = process.platform === "win32"
    ? {
        command: "cmd",
        args: ["/c", `start "" "${url}"`],
        options: { windowsVerbatimArguments: true },
      }
    : process.platform === "darwin"
      ? { command: "open", args: [url], options: {} }
      : { command: "xdg-open", args: [url], options: {} };
  try {
    const child = spawn(launch.command, launch.args, {
      stdio: "ignore",
      windowsHide: true,
      detached: true,
      ...launch.options,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function pkcePair() {
  const verifier = randomBytes(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function authorizeUrl(state, challenge, redirectUri) {
  const url = new URL(`${OAUTH_ISSUER}/oauth/authorize`);
  const params = {
    response_type: "code",
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: OAUTH_SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    originator: OAUTH_ORIGINATOR,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

function htmlPage(title, detail) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{font:15px/1.6 -apple-system,Segoe UI,sans-serif;margin:64px auto;max-width:520px;color:#111}
h1{font-size:19px}p{color:#555}</style>
<h1>${title}</h1><p>${detail}</p>`;
}

async function exchangeCode(code, verifier, redirectUri) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: OAUTH_CLIENT_ID,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
  const response = await fetch(`${OAUTH_ISSUER}/oauth/token`, {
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
    throw new Error(`OAuth exchange failed (HTTP ${response.status}): ${text.slice(0, 240)}`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("OAuth exchange returned an invalid JSON payload");
  }
  if (typeof payload?.access_token !== "string" || !payload.access_token) {
    throw new Error("OAuth exchange returned no access_token");
  }
  return {
    accessToken: payload.access_token,
    refreshToken: typeof payload.refresh_token === "string" ? payload.refresh_token : "",
    idToken: typeof payload.id_token === "string" ? payload.id_token : "",
  };
}

/**
 * Runs the same browser flow Codex CLI uses, but stores the resulting tokens in
 * the DSCodex pool instead of overwriting ~/.codex/auth.json. That is what makes
 * a second account possible without signing the first one out.
 */
export async function loginAccount({ label = "", openBrowser: shouldOpen = true } = {}) {
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(32).toString("base64url");
  let redirectUri = "";

  let settle;
  const codePromise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  let settled = false;
  const succeed = (value) => { if (!settled) { settled = true; settle.resolve(value); } };
  const fail = (error) => { if (!settled) { settled = true; settle.reject(error); } };

  const server = http.createServer((request, response) => {
    const target = new URL(request.url ?? "/", "http://localhost");
    if (target.pathname !== OAUTH_CALLBACK_PATH) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    const error = target.searchParams.get("error");
    const code = target.searchParams.get("code");
    const returnedState = target.searchParams.get("state");
    if (error) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(htmlPage("Sign-in cancelled", `The provider returned: ${error}`));
      fail(new Error(`Sign-in was rejected: ${error}`));
      return;
    }
    if (returnedState !== state) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(htmlPage("Sign-in rejected", "The OAuth state did not match this request."));
      fail(new Error("OAuth state mismatch"));
      return;
    }
    if (!code) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(htmlPage("Sign-in failed", "No authorization code was returned."));
      fail(new Error("OAuth callback contained no code"));
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(htmlPage("Signed in", "DSCodex stored the account. You can close this tab."));
    succeed(code);
  });

  // Walk the port range the official CLI uses. The port that actually bound is
  // the one that must appear in redirect_uri, so it is resolved before the URL
  // is built.
  const port = await listenOnFirstFreePort(server, OAUTH_CALLBACK_PORTS).catch((error) => {
    throw new Error(
      `Could not bind an OAuth callback port (${OAUTH_CALLBACK_PORTS[0]}-${OAUTH_CALLBACK_PORTS.at(-1)}): `
        + `${error instanceof Error ? error.message : String(error)}. Close the Codex app and retry.`,
    );
  });
  redirectUri = `http://localhost:${port}${OAUTH_CALLBACK_PATH}`;
  const url = authorizeUrl(state, challenge, redirectUri);

  const timeout = setTimeout(() => {
    fail(new Error("Sign-in timed out after 5 minutes"));
  }, LOGIN_TIMEOUT_MS);

  console.log(`Listening for the OAuth callback on ${redirectUri}`);
  console.log(`Open this URL to sign in:\n  ${url}`);
  if (shouldOpen && !openBrowser(url)) {
    console.log("(Could not launch a browser automatically; open the URL above manually.)");
  }

  try {
    const code = await codePromise;
    const tokens = await exchangeCode(code, verifier, redirectUri);
    return tokens;
  } finally {
    clearTimeout(timeout);
    server.close();
  }
}

function listenOnFirstFreePort(server, ports) {
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = () => {
      if (index >= ports.length) {
        reject(new Error("every port in the range is in use"));
        return;
      }
      const port = ports[index];
      index += 1;
      const onError = (error) => {
        server.off("listening", onListening);
        if (error?.code === "EADDRINUSE") attempt();
        else reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve(server.address().port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    };
    attempt();
  });
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function pad(value, width) {
  const text = String(value ?? "");
  return text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length);
}

function formatReset(resetAt) {
  const at = Number(resetAt) || 0;
  if (!at) return "-";
  const ms = at > 1e12 ? at : at * 1000;
  const delta = ms - Date.now();
  if (!Number.isFinite(delta) || delta <= 0) return "due";
  const minutes = Math.round(delta / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
}

function formatPercent(value) {
  return typeof value === "number" ? `${Math.round(value)}%` : "-";
}

function statusCell(entry) {
  if (entry.needsLogin) return "needs login";
  if (!entry.enabled) return "disabled";
  if (entry.cooldownSeconds > 0) return `cooldown ${entry.cooldownSeconds}s`;
  if (entry.usedPercent !== null && entry.usedPercent >= 100) return "exhausted";
  return "ready";
}

function printAccounts(pool) {
  const status = pool.status();
  if (!status.count) {
    console.log("No pooled accounts yet. Add one with:\n  dscodex accounts login --label main");
    return;
  }
  console.log(
    pad("ID", 22) + pad("LABEL", 18) + pad("EMAIL", 30)
      + pad("PLAN", 8) + pad("USED", 7) + pad("RESET", 8) + "STATUS",
  );
  for (const entry of status.accounts) {
    console.log(
      pad(entry.id, 22) + pad(entry.label, 18) + pad(entry.email || "-", 30)
        + pad(entry.planType || "-", 8) + pad(formatPercent(entry.usedPercent), 7)
        + pad(formatReset(entry.resetAt), 8) + statusCell(entry),
    );
  }
  console.log(`\n${status.count} account(s); requests spread least-recently-used first, sticky per thread.`);
}

// ---------------------------------------------------------------------------
// Command entry point
// ---------------------------------------------------------------------------

function resolveTarget(pool, key) {
  if (!key) throw new Error("Which account? Pass an id, label, or e-mail prefix");
  const needle = key.toLowerCase();
  const accounts = pool.list();
  const exact = accounts.find((account) => account.id === key);
  if (exact) return exact;
  const matches = accounts.filter((account) => (
    account.label.toLowerCase() === needle
    || account.email.toLowerCase() === needle
    || account.id.startsWith(key)
    || account.email.toLowerCase().startsWith(needle)
    || account.label.toLowerCase().startsWith(needle)
  ));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`Ambiguous account "${key}": ${matches.map((account) => account.label).join(", ")}`);
  }
  throw new Error(`No account matches "${key}"`);
}

function readCodexAuthTokens(paths) {
  if (!existsSync(paths.codexAuth)) {
    throw new Error(`No Codex login found at ${paths.codexAuth}; run \`codex login\` first`);
  }
  const parsed = JSON.parse(readFileSync(paths.codexAuth, "utf8"));
  const tokens = parsed?.tokens;
  if (!tokens?.access_token || !tokens?.refresh_token) {
    throw new Error(
      `${paths.codexAuth} does not contain a ChatGPT OAuth login `
        + "(an API-key login cannot be pooled: it has no refresh token)",
    );
  }
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    idToken: tokens.id_token ?? "",
    accountId: tokens.account_id ?? "",
  };
}

function readFlag(args, name) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return "";
  const value = args[index + 1];
  return value && !value.startsWith("--") ? value : "";
}

// Adding a token set for an account already in the pool silently replaced it,
// which looked like a successful second sign-in while the pool size never moved.
// Report which branch was taken instead of a blanket "Added".
function addWithReport(pool, { label, tokens }) {
  const accountId = extractAccountId(tokens.idToken);
  const existing = accountId
    ? pool.list().find((account) => account.accountId === accountId)
    : null;
  const account = pool.add({ label, tokens });
  if (existing) {
    console.log(
      `That sign-in is ${account.email || account.label}, which was already in the pool — `
        + "its tokens were refreshed. No new account was added.",
    );
    console.log(
      "To add a different account, open the link in a private window (`--no-browser`), "
        + "or sign out of this one in your browser first.",
    );
    return account;
  }
  console.log(`Added ${account.label} (${account.email || account.id}) — pool now has ${pool.size}.`);
  console.log("The running router picks this up automatically.");
  return account;
}

export async function manageAccounts(subcommand, args, paths) {
  const pool = createAccountPool({ file: paths.accountsFile, keyFile: paths.keyFile });

  switch (subcommand) {
    case "list":
    case "status": {
      printAccounts(pool);
      return;
    }
    case "login": {
      const label = readFlag(args, "label");
      const tokens = await loginAccount({ label, openBrowser: !args.includes("--no-browser") });
      addWithReport(pool, { label, tokens });
      return;
    }
    case "add": {
      const label = readFlag(args, "label");
      const fromAuth = args.includes("--from-auth");
      const accessToken = readFlag(args, "access-token");
      const tokens = fromAuth
        ? readCodexAuthTokens(paths)
        : {
          accessToken,
          refreshToken: readFlag(args, "refresh-token"),
          idToken: readFlag(args, "id-token"),
          accountId: "",
        };
      if (!tokens.accessToken) {
        throw new Error(
          "Usage: dscodex accounts add --from-auth [--label NAME]\n"
            + "   or: dscodex accounts add --access-token A --refresh-token R [--id-token I] [--label NAME]\n"
            + "   or: dscodex accounts login --label NAME   (signs in a second account without touching auth.json)",
        );
      }
      addWithReport(pool, { label, tokens });
      return;
    }
    case "remove": {
      const account = resolveTarget(pool, args[0]);
      pool.remove(account.id);
      console.log(`Removed ${account.label} (${account.id})`);
      console.log("Restart the router (stop && start) if it is running.");
      return;
    }
    case "enable":
    case "disable": {
      const account = resolveTarget(pool, args[0]);
      account.enabled = subcommand === "enable";
      pool.save();
      console.log(`${account.label} is now ${account.enabled ? "enabled" : "disabled"}`);
      return;
    }
    case "refresh": {
      const targets = args[0] ? [resolveTarget(pool, args[0])] : pool.list();
      if (!targets.length) {
        console.log("No accounts to refresh.");
        return;
      }
      for (const account of targets) {
        try {
          await pool.ensureFresh(account, { force: true });
          console.log(`${pad(account.label, 16)} refreshed (expires ${new Date((account.expiresAt || 0) * 1000).toISOString()})`);
        } catch (error) {
          console.error(`${pad(account.label, 16)} FAILED: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 1;
        }
      }
      return;
    }
    case "quota": {
      const targets = args[0] ? [resolveTarget(pool, args[0])] : pool.list();
      if (!targets.length) {
        console.log("No accounts to probe.");
        return;
      }
      for (const account of targets) {
        try {
          await pool.ensureFresh(account);
          const quota = await pool.refreshQuota(account, { force: true });
          if (!quota) {
            console.error(`${pad(account.label, 16)} probe failed: ${account.lastError || "no response"}`);
            process.exitCode = 1;
            continue;
          }
          console.log(
            `${pad(account.label, 16)} ${pad(quota.planType || "-", 8)}`
              + `used ${pad(formatPercent(quota.usedPercent), 6)}`
              + `weekly ${pad(formatPercent(quota.weeklyPercent), 6)}`
              + `resets in ${formatReset(quota.resetAt)}`,
          );
        } catch (error) {
          console.error(`${pad(account.label, 16)} FAILED: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 1;
        }
      }
      return;
    }
    default:
      throw new Error(
        `Unknown accounts subcommand: ${subcommand}\n`
          + "Try: list | login | add | remove | enable | disable | refresh | quota",
      );
  }
}

export { authorizeUrl, listenOnFirstFreePort };
