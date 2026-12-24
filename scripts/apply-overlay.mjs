#!/usr/bin/env node
// Applies our hot-fix overlay (patches.json) on top of an upstream index.json.
// Usage: node scripts/apply-overlay.mjs --index <index.json> --patches <patches.json> [--out <index.json>]
// Rule: a patch wins only if its versionCode is HIGHER than upstream's.
// If upstream catches up, the patch silently loses and the entry is reported as "superseded".

import { readFileSync, writeFileSync } from "node:fs";

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const indexPath = arg("index");
const patchesPath = arg("patches");
if (!indexPath || !patchesPath) {
  console.error("Usage: apply-overlay.mjs --index <index.json> --patches <patches.json> [--out <file>]");
  process.exit(2);
}
const outPath = arg("out", indexPath);

const readJson = (p) => JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
const index = readJson(indexPath);
const patchFile = readJson(patchesPath);
const patches = patchFile.patches ?? patchFile;

// Support both repo formats: v2 object { extensionList: { extensions } } and plain array.
const list = Array.isArray(index) ? index : index?.extensionList?.extensions;
if (!Array.isArray(list)) {
  console.error("index.json: cannot find extension list");
  process.exit(1);
}

const applied = [];
const superseded = [];
const unmatched = [];

for (const [packageName, patch] of Object.entries(patches)) {
  const ext = list.find((e) => e.packageName === packageName);
  if (!ext) {
    unmatched.push(packageName);
    continue;
  }
  const upCode = Number(ext.versionCode);
  const ourCode = Number(patch.versionCode);
  if (!Number.isFinite(ourCode) || ourCode <= upCode) {
    superseded.push(`${packageName} (ours ${patch.versionCode} <= upstream ${ext.versionCode})`);
    continue;
  }
  ext.versionCode = String(patch.versionCode);
  if (patch.versionName) ext.versionName = patch.versionName;
  if (patch.apkUrl) ext.resources = { ...ext.resources, apkUrl: patch.apkUrl };
  if (patch.jarUrl) ext.resources = { ...ext.resources, jarUrl: patch.jarUrl };
  ext.patchedByUs = true;
  ext.patchNote = patch.note ?? "";
  applied.push(`${packageName} ${ext.versionCode ?? upCode} -> ${patch.versionCode}`);
}

// Android refreshes the seeded name and badge from this metadata.
if (!Array.isArray(index)) {
  index.name = "Manga Reader";
  index.badgeLabel = "MR";
}
writeFileSync(outPath, JSON.stringify(index));

console.log(`extensions: ${list.length}`);
console.log(`patches applied: ${applied.length}`);
for (const a of applied) console.log(`  + ${a}`);
if (superseded.length) {
  console.log(`superseded by upstream (${superseded.length}):`);
  for (const s of superseded) console.log(`  = ${s}`);
}
if (unmatched.length) {
  console.log(`not found upstream (${unmatched.length}):`);
  for (const u of unmatched) console.log(`  ? ${u}`);
}
