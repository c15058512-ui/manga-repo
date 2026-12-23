#!/usr/bin/env node
// Repo integrity check: validates index.json structure and (optionally) that
// extension download links for a watched set respond with HTTP 200.
//
// Usage:
//   node scripts/check-repo.mjs --index <index.json> [--out report.json]
//   node scripts/check-repo.mjs --index <index.json> --http --watchlist watchlist.fr-en.json [--limit N]
//
// No dependencies. Exits 1 if structural errors or dead links are found.

import { readFileSync, writeFileSync } from "node:fs";

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return fallback;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

const indexPath = arg("index");
const watchPath = arg("watchlist");
const outPath = arg("out");
const limit = Number(arg("limit", "0")) || 0;
const doHttp = hasFlag("http");
if (!indexPath) {
  console.error("Usage: check-repo.mjs --index <index.json> [--http --watchlist <file>] [--limit N] [--out file]");
  process.exit(2);
}

const report = { generatedAt: new Date().toISOString(), structure: { ok: true, errors: [] }, http: [] };

const readJson = (p) => JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
const raw = readJson(indexPath);
const list = Array.isArray(raw) ? raw : raw?.extensionList?.extensions;
if (!Array.isArray(list)) {
  console.error("FATAL: no extension list in index.json");
  process.exit(1);
}
const errs = report.structure.errors;
const seenPkg = new Set();
const seenSourceId = new Set();
for (const e of list) {
  const id = e.packageName ?? "(missing packageName)";
  if (!e.packageName) errs.push("extension without packageName");
  else if (seenPkg.has(id)) errs.push(`duplicate packageName: ${id}`);
  seenPkg.add(id);
  if (!e.name) errs.push(`${id}: missing name`);
  if (!e.resources?.apkUrl) errs.push(`${id}: missing resources.apkUrl`);
  if (!e.resources?.jarUrl) errs.push(`${id}: missing resources.jarUrl`);
  if (!Number.isFinite(Number(e.versionCode))) errs.push(`${id}: non-numeric versionCode (${e.versionCode})`);
  if (!Number.isFinite(Number(e.versionCode)) === false && Number(e.versionCode) <= 0) errs.push(`${id}: versionCode <= 0`);
  if (!Array.isArray(e.sources) || e.sources.length === 0) errs.push(`${id}: no sources[]`);
  for (const s of e.sources ?? []) {
    if (!s.id) errs.push(`${id}: source without id`);
    else if (seenSourceId.has(String(s.id))) errs.push(`duplicate source id ${s.id} (${id})`);
    seenSourceId.add(String(s.id));
    if (!s.name) errs.push(`${id}: source ${s.id} without name`);
    if (!s.homeUrl) errs.push(`${id}: source ${s.id} without homeUrl`);
  }
}
report.structure.ok = errs.length === 0;

if (doHttp) {
  const watch = watchPath ? readJson(watchPath) : null;
  const wanted = new Set(Array.isArray(watch) ? watch : watch?.packageNames ?? []);
  let targets = list.filter((e) => wanted.size === 0 || wanted.has(e.packageName));
  if (limit) targets = targets.slice(0, limit);
  const check = async (e) => {
    const url = e.resources.apkUrl; // jar is published from the same release
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const res = await fetch(url, { method: "HEAD", redirect: "follow", signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) return { packageName: e.packageName, versionName: e.versionName, url, ok: true, status: res.status };
      return { packageName: e.packageName, versionName: e.versionName, url, ok: false, status: res.status };
    } catch (err) {
      return { packageName: e.packageName, versionName: e.versionName, url, ok: false, error: String(err) };
    }
  };
  const queue = [...targets];
  const workers = Array.from({ length: 8 }, async () => {
    while (queue.length) report.http.push(await check(queue.shift()));
  });
  await Promise.all(workers);
}

const dead = report.http.filter((r) => !r.ok);
console.log(`extensions: ${list.length}, sources: ${report.structure ? list.reduce((n, e) => n + (e.sources?.length ?? 0), 0) : "?"}`);
console.log(`structure: ${report.structure.ok ? "OK" : errs.length + " error(s)"}`);
for (const e of errs.slice(0, 50)) console.log(`  ! ${e}`);
if (doHttp) {
  console.log(`http checked: ${report.http.length}, dead links: ${dead.length}`);
  for (const d of dead) console.log(`  ! ${d.packageName} -> ${d.status ?? d.error}`);
}
if (outPath) {
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`report written: ${outPath}`);
}
if (!report.structure.ok || dead.length > 0) process.exit(1);
