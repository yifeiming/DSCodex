#!/usr/bin/env node
/**
 * DSCodex 配套脚本 —— 恢复 Codex 桌面端「推理强度」菜单里缺失的档位（主要是 max / 最高）。
 *
 * 原理：你在模型菜单里能看到哪些档位，是三层取交集的结果：
 *
 *     最终可见档位 = 模型目录 supported_reasoning_levels
 *                  ∩ 客户端 allowlist enabled-reasoning-efforts
 *                  ∩ 当前版本 / 账号 / 后端实际允许的范围
 *
 * DSCodex 只覆盖了第一层（openai_base_url / model_catalog_json 指向的 dscodex-models.json）
 * 和 config.toml 里 [desktop] 的一份副本；而桌面端还会读自己持久化的
 *     %USERPROFILE%\.codex\.codex-global-state.json
 *         → electron-persisted-atom-state.enabled-reasoning-efforts
 * 这个键缺失时客户端退回内置默认表（不含 max），于是菜单里没有「最高」，
 * DeepSeek Flash 就只剩「高」一档，看起来像"没法选"。
 *
 * 本脚本只做一件事：把该键写成 low, medium, high, xhigh, max, ultra。
 * 不碰 auth.json、不读 Key、不打印状态文件里的任何其它内容。
 *
 * 用法（务必先在托盘 / 任务管理器里「完全退出」ChatGPT / Codex 桌面端）：
 *
 *   node fix-reasoning-efforts.mjs                  # 只体检，不写入
 *   node fix-reasoning-efforts.mjs --write          # 备份 + 原子写入
 *   node fix-reasoning-efforts.mjs --restore <备份文件>
 */

import {
  copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const WANT = ["low", "medium", "high", "xhigh", "max", "ultra"];
const ATOM = "electron-persisted-atom-state";
const KEY = "enabled-reasoning-efforts";
const STATE = join(homedir(), ".codex", ".codex-global-state.json");
const FRESH_SECONDS = 120; // 文件刚被写过 = 客户端可能还在跑

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const FORCE = args.includes("--force");
const RESTORE = args.includes("--restore") ? args[args.indexOf("--restore") + 1] : null;

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function loadState(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function currentList(state) {
  const atom = state[ATOM];
  if (!atom || typeof atom !== "object") return { present: false, value: null };
  if (!(KEY in atom)) return { present: false, value: null };
  const v = atom[KEY];
  return { present: true, value: Array.isArray(v) ? v : null };
}

function describe() {
  if (!existsSync(STATE)) {
    console.log(`!! 找不到 ${STATE}`);
    return null;
  }
  let state;
  try {
    state = loadState(STATE);
  } catch (err) {
    console.log(`!! 解析失败：${err.message}`);
    return null;
  }
  const { present, value } = currentList(state);
  const age = Math.round((Date.now() - statSync(STATE).mtimeMs) / 1000);
  console.log(`文件        : ${STATE}`);
  console.log(`最后修改    : ${age} 秒前`);
  console.log(`${ATOM}.${KEY}`);
  console.log(`  是否存在  : ${present ? "是" : "否（客户端将退回内置默认表）"}`);
  console.log(`  当前值    : ${present ? JSON.stringify(value) : "(无)"}`);
  const missing = WANT.filter((e) => !(value ?? []).includes(e));
  console.log(`  缺少档位  : ${missing.length ? missing.join(", ") : "无"}`);
  console.log(`  目标值    : ${JSON.stringify(WANT)}`);
  return { state, present, value };
}

// ---- restore ----------------------------------------------------------------
if (RESTORE) {
  if (!existsSync(RESTORE)) {
    console.log(`!! 备份不存在：${RESTORE}`);
    process.exit(1);
  }
  const safety = `${STATE}.before-restore-${stamp()}`;
  copyFileSync(STATE, safety);
  copyFileSync(RESTORE, STATE);
  console.log(`已回滚：${RESTORE} → ${STATE}`);
  console.log(`回滚前的状态已另存：${safety}`);
  process.exit(0);
}

// ---- check ------------------------------------------------------------------
const check = describe();
if (!check) process.exit(1);
if (!WRITE) {
  console.log("\n(体检模式，未改动任何文件。确认上面「缺少档位」非空后，完全退出桌面端再跑 --write。)");
  process.exit(0);
}
if (check.present && check.value && WANT.every((e) => check.value.includes(e))) {
  console.log("\n已经包含全部档位，无需改动。");
  process.exit(0);
}

// ---- write ------------------------------------------------------------------
const age = (Date.now() - statSync(STATE).mtimeMs) / 1000;
if (age < FRESH_SECONDS && !FORCE) {
  console.log(`\n!! 该文件 ${Math.round(age)} 秒前刚被写过，桌面端可能还在运行。`);
  console.log("   请完全退出 ChatGPT / Codex（托盘图标也要退）后再跑一次。");
  console.log("   刚退出时它自己会再写一次这个文件，所以 mtime 很新是正常的 ——");
  console.log("   确认进程确实没了，就加 --force 跳过这道检查。");
  process.exit(1);
}

const backup = `${STATE}.bak-${stamp()}`;
copyFileSync(STATE, backup);

const before = loadState(STATE);
const beforeKeys = Object.keys(before);
const atomBefore = before[ATOM];

const next = { ...before };
next[ATOM] = { ...(atomBefore ?? {}), [KEY]: WANT };

// 只改这一个键：其余顶层键与原对象逐字节等价（除格式外）
const roundTrip = JSON.parse(JSON.stringify(next));
if (roundTrip[ATOM][KEY].join() !== WANT.join()) throw new Error("写入前自检失败");
for (const k of beforeKeys) {
  if (k === ATOM) continue;
  if (JSON.stringify(roundTrip[k]) !== JSON.stringify(before[k])) throw new Error(`键 ${k} 被意外改动`);
}

const text = `${JSON.stringify(next, null, 2)}\n`;
const tmp = `${STATE}.dscodex-tmp-${process.pid}`;
writeFileSync(tmp, text, { mode: 0o600 });
renameSync(tmp, STATE);

console.log(`\n备份        : ${backup}`);
console.log(`写入        : ${STATE}`);
console.log(`${ATOM}.${KEY} = ${JSON.stringify(WANT)}`);
console.log("\n下一步：重启 ChatGPT / Codex 桌面端 → 新建一个任务 → 再看推理强度菜单。");
