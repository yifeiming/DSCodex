// DSCodex diagnostic: scan Codex session history for content parts DeepSeek cannot parse.
//
// Usage:
//   node audit-content-parts.mjs                 # scans ~/.codex/sessions
//   node audit-content-parts.mjs D:\some\dir     # scans another rollout directory
//
// DeepSeek's Responses API accepts only a fixed set of content-part variants (README /
// deployment manual 7.11). A Codex sub-agent message (`agent_message`) carries an
// OpenAI-sealed `{"type":"encrypted_content"}` part beside its plain-text header, and
// once such an item is in the session history every DeepSeek turn replays it and fails:
//   Failed to deserialize the JSON body into the target type: input: unknown variant
//   `encrypted_content`, expected one of `input_text`, `output_text`, `input_image`, `input_file`
// convertInputItem() in src/proxy.mjs now drops those parts before forwarding, so
// finding them here is expected — this script only reports where they are.
// Read-only: it never writes to a session file.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = process.argv[2] ?? path.join(os.homedir(), ".codex", "sessions");
const MAX_FILE_BYTES = 40 * 1024 * 1024;

// Allowed content-part variants per item type (measured against api.deepseek.com, 2026-09-16)
const ALLOWED = {
  reasoning: new Set(["reasoning_text", "summary_text"]),
  other: new Set(["input_text", "output_text", "input_image", "input_file"]),
};

function* walkJsonl(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walkJsonl(full);
    else if (entry.name.endsWith(".jsonl")) yield full;
  }
}

const offenders = new Map();
const perFile = [];
let files = 0;
let bytes = 0;

for (const file of walkJsonl(root)) {
  const size = fs.statSync(file).size;
  if (size > MAX_FILE_BYTES) continue;
  files += 1;
  bytes += size;
  let hits = 0;
  fs.readFileSync(file, "utf8").split("\n").forEach((line, index) => {
    if (!line.includes('"content"')) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const payload = entry.payload ?? entry;
    if (!Array.isArray(payload?.content)) return;
    const allowed = ALLOWED[payload.type] ?? ALLOWED.other;
    for (const part of payload.content) {
      if (!part?.type || allowed.has(part.type)) continue;
      hits += 1;
      const key = `${payload.type} + ${part.type}`;
      const bucket = offenders.get(key) ?? { count: 0, sample: `${path.basename(file)} line[${index}]` };
      bucket.count += 1;
      offenders.set(key, bucket);
    }
  });
  if (hits) perFile.push({ name: path.basename(file), hits });
}

console.log(`scanned ${files} rollout file(s), ${(bytes / 1024 / 1024).toFixed(1)} MiB`);
if (offenders.size === 0) {
  console.log("ok  no content part DeepSeek would reject");
} else {
  console.log("");
  console.log("content parts DSCodex strips before forwarding (harmless in history):");
  for (const [key, bucket] of [...offenders.entries()].sort((a, b) => b[1].count - a[1].count)) {
    console.log(`  ${String(bucket.count).padStart(6)}  ${key}   e.g. ${bucket.sample}`);
  }
  console.log("");
  console.log("rollout files with the most hits:");
  for (const item of perFile.sort((a, b) => b.hits - a.hits).slice(0, 10)) {
    console.log(`  ${String(item.hits).padStart(6)}  ${item.name}`);
  }
}
