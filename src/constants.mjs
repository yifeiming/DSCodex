import { homedir } from "node:os";
import { join } from "node:path";

export const VERSION = "1.2.1";
export const DEFAULT_PORT = 10110;
export const HOST = "127.0.0.1";
// 2026-10-27 update: 对齐 DeepSeek 官方当前模型命名 (旧 deepseek-chat / deepseek-reasoner
// 已于 2026-07-24 弃用). flash 走 V4-Flash, pro 是旗舰 V4-Pro, 两者独立路由到上游.
export const DEEPSEEK_MODELS = Object.freeze([
  Object.freeze({
    pickerSlug: "deepseek/deepseek-v4-flash",
    wireModel: "deepseek-v4-flash",
    displayName: "🐳 DeepSeek V4-Flash",
    productName: "DeepSeek V4-Flash",
  }),
  Object.freeze({
    pickerSlug: "deepseek/deepseek-v4-pro",
    wireModel: "deepseek-v4-pro",
    displayName: "🐳 DeepSeek V4-Pro",
    productName: "DeepSeek V4-Pro",
  }),
]);

// Legacy aliases / 旧会话里残留的模型名一律路由到 v4-flash (默认).
const LEGACY_DEEPSEEK_MODELS = new Set([
  "deepseek-flash",
  "deepseek-chat",
  "deepseek-reasoner",
  "deepseek-v4-flash-vision-exp",
]);
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const OAUTH_ISSUER = "https://auth.openai.com";
// Public client id of OpenAI's own Codex CLI; the same one the token in
// ~/.codex/auth.json was issued to, so refreshes stay on the same client.
export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const MANAGED_MARKER = "# DSCodex managed; remove with `dscodex uninstall`";

export function deepSeekModelFor(model) {
  if (typeof model !== "string") return null;
  const wireModel = model.startsWith("deepseek/") ? model.slice("deepseek/".length) : model;
  // 精确匹配当前在册模型 (v4-flash / v4-pro), 各走各的上游模型名.
  const exact = DEEPSEEK_MODELS.find((m) => m.wireModel === wireModel);
  if (exact) return exact;
  // 旧别名 / 历史会话残留统一路由到 v4-flash (默认).
  if (LEGACY_DEEPSEEK_MODELS.has(wireModel)) return DEEPSEEK_MODELS[0];
  return null;
}

export function resolveCodexHome(env = process.env) {
  return env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

// Windows cannot spawn .cmd/.bat directly (CreateProcess needs an .exe), so those
// launchers must go through the command interpreter. POSIX scripts need no shell.
export function needsShellSpawn(executablePath, platform = process.platform) {
  return platform === "win32" && /\.(?:cmd|bat)$/i.test(executablePath);
}

export function pathsFor(codexHome) {
  return {
    config: join(codexHome, "config.toml"),
    cache: join(codexHome, "models_cache.json"),
    catalog: join(codexHome, "dscodex-models.json"),
    backup: join(codexHome, "config.toml.pre-dscodex.bak"),
    stateDir: join(codexHome, "dscodex"),
    keyFile: join(codexHome, "dscodex", "config.json"),
    accountsFile: join(codexHome, "dscodex", "accounts.dat"),
    codexAuth: join(codexHome, "auth.json"),
    selectionState: join(codexHome, "dscodex", "model-selections.json"),
    bridgeShim: join(codexHome, "dscodex", "codex-cli-bridge.sh"),
    pid: join(codexHome, "dscodex", "server.pid"),
    log: join(codexHome, "dscodex", "server.log"),
  };
}
