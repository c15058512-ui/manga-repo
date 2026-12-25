#!/usr/bin/env node
// Repo integrity check: validates index.json structure and (optionally) that
// extension download links (APK + JAR) for a watched set respond with HTTP 200/206.
//
// Usage:
//   node scripts/check-repo.mjs --index <index.json> [--min-extensions N] [--expected-signing-key <hex>] [--reject-extension-list-url] [--out report.json]
//   node scripts/check-repo.mjs --index <index.json> --http --watchlist watchlist.fr-en.json [--limit N]
//
// No dependencies. Exits 1 if structural errors or dead links are found.

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseUrl, probe, readJson } from "./health-lib.mjs";

const isPositiveInt = v => /^\d+$/.test(String(v)) && Number.isSafeInteger(Number(v)) && Number(v) > 0;
const isNonEmpty = v => typeof v === "string" && v.trim().length > 0;
const isHttps = v => parseUrl(v)?.protocol === "https:";
const isHomeUrl = v => ["http:", "https:", "smb:"].includes(parseUrl(v)?.protocol);

export function validateIndex(raw, {
  minExtensions = 1,
  expectedSigningKey = null,
  rejectExtensionListUrl = false,
} = {}) {
  const list = Array.isArray(raw) ? raw : raw?.extensionList?.extensions;
  if (!Array.isArray(list)) {
    return { ok: false, errors: ["no extension list in index.json"], count: 0, sources: 0 };
  }
  const errs = [];
  if (list.length < minExtensions) {
    errs.push(`extension count ${list.length} is below minimum floor ${minExtensions}`);
  }
  if (!Array.isArray(raw)) {
    if (rejectExtensionListUrl && raw?.extensionListUrl) {
      errs.push("unexpected extensionListUrl in index.json");
    }
    if (expectedSigningKey !== null) {
      if (!/^[a-f0-9]{64}$/i.test(expectedSigningKey)) {
        errs.push("invalid expectedSigningKey argument");
      } else if (String(raw?.signingKey ?? "").toLowerCase() !== expectedSigningKey.toLowerCase()) {
        errs.push(`signingKey mismatch (got ${raw?.signingKey ?? "missing"})`);
      }
    }
  }

  const seenPkg = new Set();
  const seenSourceId = new Set();
  let sources = 0;
  for (const e of list) {
    const id = e?.packageName ?? "(missing packageName)";
    if (!isNonEmpty(e?.packageName)) errs.push("extension without packageName");
    else if (seenPkg.has(id)) errs.push(`duplicate packageName: ${id}`);
    seenPkg.add(id);
    if (!isNonEmpty(e?.name)) errs.push(`${id}: missing name`);
    if (!isHttps(e?.resources?.apkUrl)) errs.push(`${id}: missing or non-HTTPS resources.apkUrl`);
    if (!isHttps(e?.resources?.jarUrl)) errs.push(`${id}: missing or non-HTTPS resources.jarUrl`);
    if (!isPositiveInt(e?.versionCode)) errs.push(`${id}: invalid versionCode (${e?.versionCode})`);
    if (!Array.isArray(e?.sources) || e.sources.length === 0) errs.push(`${id}: no sources[]`);
    for (const s of e?.sources ?? []) {
      sources++;
      if (!s?.id) errs.push(`${id}: source without id`);
      else if (seenSourceId.has(String(s.id))) errs.push(`duplicate source id ${s.id} (${id})`);
      seenSourceId.add(String(s?.id));
      if (!isNonEmpty(s?.name)) errs.push(`${id}: source ${s?.id} without name`);
      if (!isNonEmpty(s?.language)) errs.push(`${id}: source ${s?.id} without language`);
      if (!isHomeUrl(s?.homeUrl)) errs.push(`${id}: source ${s?.id} invalid homeUrl`);
    }
  }
  return { ok: errs.length === 0, errors: errs, count: list.length, sources };
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return fallback;
}
const hasFlag = name => process.argv.includes(`--${name}`);

async function main() {
  const indexPath = arg("index");
  const watchPath = arg("watchlist");
  const outPath = arg("out");
  const limit = Number(arg("limit", "0")) || 0;
  const minRaw = arg("min-extensions", "1");
  const minExtensions = Number(minRaw);
  if (!/^\d+$/.test(minRaw) || !Number.isSafeInteger(minExtensions) || minExtensions < 0) {
    console.error("Invalid --min-extensions");
    process.exit(2);
  }
  const expectedSigningKey = arg("expected-signing-key");
  const rejectExtensionListUrl = hasFlag("reject-extension-list-url");
  const doHttp = hasFlag("http");
  if (!indexPath) {
    console.error("Usage: check-repo.mjs --index <index.json> [--min-extensions N] [--expected-signing-key <hex>] [--reject-extension-list-url] [--http --watchlist <file>] [--limit N] [--out file]");
    process.exit(2);
  }

  const raw = readJson(indexPath);
  const structure = validateIndex(raw, { minExtensions, expectedSigningKey, rejectExtensionListUrl });
  const list = Array.isArray(raw) ? raw : raw?.extensionList?.extensions ?? [];
  const report = {
    generatedAt: new Date().toISOString(),
    structure: { ok: structure.ok, errors: structure.errors },
    http: [],
  };

  if (doHttp && Array.isArray(list)) {
    const watch = watchPath ? readJson(watchPath) : null;
    const entries = Array.isArray(watch) ? watch : watch?.packageNames ?? [];
    const wanted = new Set(entries.map(e => (typeof e === "string" ? e : e?.packageName)));
    let targets = list.filter(e => wanted.size === 0 || wanted.has(e.packageName));
    if (limit) targets = targets.slice(0, limit);
    const jobs = targets.flatMap(e => [
      { e, asset: "apk", url: e.resources?.apkUrl },
      { e, asset: "jar", url: e.resources?.jarUrl },
    ]);
    let next = 0;
    const workers = Array.from({ length: Math.min(8, jobs.length) }, async () => {
      while (next < jobs.length) {
        const { e, asset, url } = jobs[next++];
        const res = await probe(url, "asset", 20000);
        report.http.push({
          packageName: e.packageName,
          versionName: e.versionName,
          asset,
          url,
          ok: res.status === "ok",
          status: res.code,
          ...(res.error ? { error: res.error } : {}),
        });
      }
    });
    await Promise.all(workers);
  }

  const dead = report.http.filter(r => !r.ok);
  console.log(`extensions: ${structure.count}, sources: ${structure.sources}`);
  console.log(`structure: ${report.structure.ok ? "OK" : report.structure.errors.length + " error(s)"}`);
  for (const e of report.structure.errors.slice(0, 50)) console.log(`  ! ${e}`);
  if (doHttp) {
    console.log(`http checked: ${report.http.length}, dead links: ${dead.length}`);
    for (const d of dead) console.log(`  ! ${d.packageName} (${d.asset}) -> ${d.status ?? d.error}`);
  }
  if (outPath) {
    writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`report written: ${outPath}`);
  }
  if (!report.structure.ok || dead.length > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
