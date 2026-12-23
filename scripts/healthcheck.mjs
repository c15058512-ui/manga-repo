#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { extensions, parseUrl, probe, readJson, request } from "./health-lib.mjs";

const priority = ["invalid_structure", "dead_link", "http_error", "timeout", "challenge_suspected", "ok"];

export function aggregate({ structure, assets, sources }) {
  const statuses = new Set([structure.status, "ok"]);
  for (const check of [assets.apk, assets.jar]) {
    statuses.add(check.status === "dns_error" ? "dead_link" : check.status);
  }
  for (const { checks } of sources) {
    for (const { status } of Object.values(checks)) {
      if (status === "skipped") continue;
      if (["dns_error", "parked_or_empty"].includes(status)) statuses.add("dead_link");
      else statuses.add(priority.includes(status) ? status : "http_error");
    }
  }
  return priority.find(status => statuses.has(status));
}

function counts(values) {
  const map = new Map();
  for (const key of values) map.set(key, (map.get(key) ?? 0) + 1);
  return map;
}

const sourcesOf = ext => Array.isArray(ext?.sources) ? ext.sources : [];
const text = value => typeof value === "string" && value.trim().length > 0;
const validUrl = (value, home = false) => text(value) &&
  (home ? ["http:", "https:", "smb:"] : ["http:", "https:"]).includes(parseUrl(value)?.protocol);

export function selectWatched(index, watchlist, { only, limit } = {}) {
  const list = extensions(index);
  const byName = new Map(list.map(e => [e?.packageName, e]));
  const packages = counts(list.map(e => e?.packageName));
  const ids = counts(list.flatMap(sourcesOf).map(s => String(s?.id)));
  const entries = Array.isArray(watchlist) ? watchlist : watchlist?.packageNames;
  if (!Array.isArray(entries) || !entries.length) throw new Error("Missing or empty watchlist");
  const names = new Set(entries.map(e => typeof e === "string" ? e : e?.packageName));
  if ([...names].some(n => !text(n) || !/^[\w.]+$/.test(n))) throw new Error("Invalid watchlist packageName");
  if (only && !names.has(only)) throw new Error("--only package is not on the watchlist");
  return (only ? [only] : [...names]).slice(0, limit).map(packageName => {
    const ext = byName.get(packageName);
    const errors = [];
    if (!ext) errors.push("Package missing from index");
    else {
      if (packages.get(packageName) > 1) errors.push("Duplicate packageName");
      if (!text(ext.name)) errors.push("Missing name");
      if (!/^\d+$/.test(String(ext.versionCode)) || !Number.isSafeInteger(Number(ext.versionCode)) || Number(ext.versionCode) <= 0) {
        errors.push("Invalid versionCode");
      }
      for (const key of ["apkUrl", "jarUrl"]) {
        if (!validUrl(ext.resources?.[key])) errors.push(`Missing or invalid resources.${key}`);
      }
      if (!sourcesOf(ext).length) errors.push("Missing or empty sources");
      sourcesOf(ext).forEach((s, i) => {
        if (!s?.id) errors.push(`sources[${i}]: missing id`);
        else if (ids.get(String(s.id)) > 1) errors.push(`sources[${i}]: duplicate id`);
        if (!text(s?.name)) errors.push(`sources[${i}]: missing name`);
        if (!text(s?.language)) errors.push(`sources[${i}]: missing language`);
        if (!validUrl(s?.homeUrl, true)) errors.push(`sources[${i}]: missing or invalid homeUrl`);
      });
    }
    return { packageName, ext, structure: { status: errors.length ? "invalid_structure" : "ok", errors } };
  });
}

export async function checkWatched(targets, { concurrency = 8, timeoutMs = 15000 } = {}) {
  // Limit individual requests, not extensions (one package can have dozens of languages).
  const cache = new Map();
  const jobs = [];
  function schedule(value, kind) {
    const url = parseUrl(value);
    if (url) url.hash = "";
    const key = `${kind}:${url?.href}`;
    if (!cache.has(key)) {
      const result = {};
      cache.set(key, result);
      jobs.push(async () => Object.assign(result, await probe(value, kind, timeoutMs)));
    }
    return cache.get(key);
  }
  const rows = targets.map(({ packageName, ext, structure }) => ({
    packageName, versionName: ext?.versionName, versionCode: ext?.versionCode, structure,
    assets: {
      apk: schedule(ext?.resources?.apkUrl, "asset"),
      jar: schedule(ext?.resources?.jarUrl, "asset"),
      icon: schedule(ext?.resources?.iconUrl, "asset"),
    },
    sources: sourcesOf(ext).map(s => ({
      id: s?.id, name: s?.name, language: s?.language,
      checks: { home: schedule(s?.homeUrl, "home") },
    })),
  }));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (next < jobs.length) await jobs[next++]();
  }));
  const byStatus = Object.fromEntries(priority.map(s => [s, 0]));
  let iconWarnings = 0, sources = 0, skippedHomes = 0;
  for (const row of rows) {
    row.status = aggregate(row);
    byStatus[row.status]++;
    row.warnings = [];
    if (row.assets.icon.status !== "ok") {
      iconWarnings++;
      row.warnings.push("icon_unavailable");
    }
    sources += row.sources.length;
    skippedHomes += row.sources.filter(s => s.checks.home.status === "skipped").length;
  }
  const summary = { total: rows.length, failed: rows.length - byStatus.ok, byStatus, iconWarnings, sources, skippedHomes };
  return { summary, rows };
}

async function loadSnapshot(path, remote, timeoutMs) {
  const url = remote && parseUrl(remote);
  let index;
  if (path) index = readJson(path);
  else {
    const response = await request(url, AbortSignal.timeout(timeoutMs), { maxBytes: 32 * 1024 * 1024 });
    if (response.code !== 200) throw new Error(`Index HTTP ${response.code}`);
    index = JSON.parse(response.body.replace(/^\uFEFF/, ""));
  }
  let upstreamCommit = index?.upstreamCommit ?? index?.upstreamSha ?? index?.commit ?? null;
  if (!upstreamCommit) {
    const file = ".last-upstream-commit";
    if (path) {
      const marker = join(dirname(path), file);
      if (existsSync(marker)) upstreamCommit = readFileSync(marker, "utf8").trim();
    } else {
      const marker = await request(new URL(file, url), AbortSignal.timeout(Math.min(timeoutMs, 5000)), { maxBytes: 128 }).catch(() => null);
      if (marker?.code === 200) upstreamCommit = marker.body.trim();
    }
  }
  return { index, upstreamCommit: /^[a-f0-9]{7,64}$/i.test(upstreamCommit) ? upstreamCommit : null };
}

function positive(value, option, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`Invalid --${option}`);
  return n;
}

async function main() {
  const flags = ["index", "index-url", "watchlist", "out", "limit", "only", "concurrency", "timeout-ms"];
  const { values: args } = parseArgs({ options: Object.fromEntries(flags.map(k => [k, { type: "string" }])) });
  if (!!args.index === !!args["index-url"] || !args.watchlist || !args.out) {
    throw new Error("Usage: healthcheck.mjs (--index <file> | --index-url <url>) --watchlist <file> --out <report.json> [--only <packageName>] [--limit N] [--concurrency N] [--timeout-ms N]");
  }
  const started = Date.now();
  const concurrency = positive(args.concurrency ?? 8, "concurrency", 64);
  const timeoutMs = positive(args["timeout-ms"] ?? 15000, "timeout-ms", 2147483647);
  const limit = args.limit === undefined ? undefined : positive(args.limit, "limit");
  const { index, upstreamCommit } = await loadSnapshot(args.index, args["index-url"], timeoutMs);
  const targets = selectWatched(index, readJson(args.watchlist), { only: args.only, limit });
  const { summary, rows } = await checkWatched(targets, { concurrency, timeoutMs });
  const report = {
    schemaVersion: 1, generatedAt: new Date().toISOString(), upstreamCommit,
    durationMs: Date.now() - started, concurrency, timeoutMs, summary, rows,
  };
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
