#!/usr/bin/env node
// Applies our hot-fix overlay (patches.json) on top of an upstream index.json.
// Usage: node scripts/apply-overlay.mjs --index <index.json> --patches <patches.json> [--out <index.json>] [--include-notes]
// Rule: a patch wins only if its versionCode is HIGHER than upstream's.
// If upstream catches up, the patch silently loses and the entry is reported as "superseded".

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_CONTACT_WEBSITE = "https://github.com/c15058512-ui/manga-repo";

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const isPositiveInt = v => /^\d+$/.test(String(v)) && Number.isSafeInteger(Number(v)) && Number(v) > 0;
const isHttpsUrl = v => {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && Boolean(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
};

function writeAtomic(outPath, data) {
  mkdirSync(dirname(outPath), { recursive: true });
  const temp = `${outPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data), { flag: "wx" });
    renameSync(temp, outPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function applyOverlay(index, patchFile, { includeNotes = false } = {}) {
  if (!isPlainObject(patchFile)) {
    throw new Error("patches.json: expected a JSON object");
  }
  const hasPatchesKey = Object.hasOwn(patchFile, "patches");
  const rawPatches = hasPatchesKey ? patchFile.patches : patchFile;
  if (!isPlainObject(rawPatches)) {
    throw new Error("patches.json: expected patches object");
  }

  // Support both repo formats: v2 object { extensionList: { extensions } } and plain array.
  const list = Array.isArray(index) ? index : index?.extensionList?.extensions;
  if (!Array.isArray(list)) {
    throw new Error("index.json: cannot find extension list");
  }

  const applied = [];
  const superseded = [];
  const unmatched = [];

  for (const [packageName, patch] of Object.entries(rawPatches)) {
    if (!hasPatchesKey && packageName.startsWith("_")) continue;
    if (!isPlainObject(patch)) {
      throw new Error(`Invalid patch entry for ${packageName}: expected object`);
    }
    const ext = list.find(e => e?.packageName === packageName);
    if (!ext) {
      unmatched.push(packageName);
      continue;
    }
    if (!isPositiveInt(ext.versionCode)) {
      throw new Error(`Invalid upstream versionCode for ${packageName}: ${ext.versionCode}`);
    }
    if (!isPositiveInt(patch.versionCode)) {
      throw new Error(`Invalid patch versionCode for ${packageName}: ${patch.versionCode}`);
    }
    const hasApk = patch.apkUrl !== undefined;
    const hasJar = patch.jarUrl !== undefined;
    if (hasApk !== hasJar) {
      throw new Error(`Patch for ${packageName} must provide both apkUrl and jarUrl together`);
    }
    if (hasApk && (!isHttpsUrl(patch.apkUrl) || !isHttpsUrl(patch.jarUrl))) {
      throw new Error(`Patch for ${packageName} must use valid https:// apkUrl and jarUrl`);
    }

    const upCode = Number(ext.versionCode);
    const ourCode = Number(patch.versionCode);
    if (ourCode <= upCode) {
      superseded.push(`${packageName} (ours ${patch.versionCode} <= upstream ${ext.versionCode})`);
      continue;
    }
    const prevCode = ext.versionCode;
    ext.versionCode = String(patch.versionCode);
    if (patch.versionName) ext.versionName = patch.versionName;
    if (hasApk && hasJar) {
      ext.resources = { ...ext.resources, apkUrl: patch.apkUrl, jarUrl: patch.jarUrl };
    }
    ext.patchedByUs = true;
    if (includeNotes && patch.note) ext.patchNote = patch.note;
    else delete ext.patchNote;
    applied.push(`${packageName} ${prevCode} -> ${patch.versionCode}`);
  }

  // Android refreshes the seeded name, badge, and contact metadata from index.json.
  if (!Array.isArray(index)) {
    index.name = "Manga Reader";
    index.badgeLabel = "MR";
    index.contact = { website: DEFAULT_CONTACT_WEBSITE, discord: null };
    delete index.iconUrl;
  }

  return { index, extensions: list.length, applied, superseded, unmatched };
}

function main() {
  const indexPath = arg("index");
  const patchesPath = arg("patches");
  if (!indexPath || !patchesPath) {
    console.error("Usage: apply-overlay.mjs --index <index.json> --patches <patches.json> [--out <file>] [--include-notes]");
    process.exit(2);
  }
  const outPath = arg("out", indexPath);
  const includeNotes = process.argv.includes("--include-notes");
  const readJson = p => JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
  const result = applyOverlay(readJson(indexPath), readJson(patchesPath), { includeNotes });
  writeAtomic(outPath, result.index);

  console.log(`extensions: ${result.extensions}`);
  console.log(`patches applied: ${result.applied.length}`);
  for (const a of result.applied) console.log(`  + ${a}`);
  if (result.superseded.length) {
    console.log(`superseded by upstream (${result.superseded.length}):`);
    for (const s of result.superseded) console.log(`  = ${s}`);
  }
  if (result.unmatched.length) {
    console.log(`not found upstream (${result.unmatched.length}):`);
    for (const u of result.unmatched) console.log(`  ? ${u}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
