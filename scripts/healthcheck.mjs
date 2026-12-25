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

function filterSourcesByLanguage(sources, languages) {
  if (!languages?.size) return sources;
  const matched = sources.filter(s => languages.has(String(s?.language ?? "").toLowerCase()));
  return matched.length ? matched : sources;
}

export function selectWatched(index, watchlist, { only, limit, languages } = {}) {
  const list = extensions(index);
  const byName = new Map(list.map(e => [e?.packageName, e]));
  const packages = counts(list.map(e => e?.packageName));
  const ids = counts(list.flatMap(sourcesOf).map(s => String(s?.id)));
  const entries = Array.isArray(watchlist) ? watchlist : watchlist?.packageNames;
  if (!Array.isArray(entries) || !entries.length) throw new Error("Missing or empty watchlist");
  const names = new Set(entries.map(e => typeof e === "string" ? e : e?.packageName));
  if ([...names].some(n => !text(n) || !/^[\w.]+$/.test(n))) throw new Error("Invalid watchlist packageName");
  if (only && !names.has(only)) throw new Error("--only package is not on the watchlist");
  const langSet = languages?.length ? new Set(languages.map(l => l.trim().toLowerCase()).filter(Boolean)) : null;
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
      const allSources = sourcesOf(ext);
      if (!allSources.length) errors.push("Missing or empty sources");
      allSources.forEach((s, i) => {
        if (!s?.id) errors.push(`sources[${i}]: missing id`);
        else if (ids.get(String(s.id)) > 1) errors.push(`sources[${i}]: duplicate id`);
        if (!text(s?.name)) errors.push(`sources[${i}]: missing name`);
        if (!text(s?.language)) errors.push(`sources[${i}]: missing language`);
        if (!validUrl(s?.homeUrl, true)) errors.push(`sources[${i}]: missing or invalid homeUrl`);
      });
    }
    return {
      packageName,
      ext,
      selectedSources: filterSourcesByLanguage(sourcesOf(ext), langSet),
      structure: { status: errors.length ? "invalid_structure" : "ok", errors },
    };
  });
}

function mapEngineStep(stepName, stepData, failure) {
  if (!stepData) return null;
  if (stepData.ok) {
    return {
      status: "ok",
      runtime: "engine-node",
      ...(stepData.count !== undefined ? { count: stepData.count } : {}),
      ...(stepData.status !== undefined ? { code: stepData.status } : {}),
      ...(stepData.bytes !== undefined ? { bytes: stepData.bytes } : {}),
      ...(stepData.contentType ? { contentType: stepData.contentType } : {}),
    };
  }
  const kind = failure?.kind ?? "http";
  const status = kind === "challenge" ? "challenge_suspected"
    : kind === "http" && /timed? ?out/i.test(failure?.message ?? "") ? "timeout"
      : "http_error";
  return {
    status,
    kind: kind === "structure" ? "parse" : kind,
    runtime: "engine-node",
    ...(failure?.status !== undefined ? { code: failure.status } : {}),
    ...(failure?.message ? { error: String(failure.message).slice(0, 200) } : {}),
  };
}

export function mergeEngineSmoke(rows, smokeReport) {
  if (!Array.isArray(smokeReport?.sources)) return rows;
  const byMihonId = new Map();
  const byPkgLang = new Map();
  for (const s of smokeReport.sources) {
    if (s.mihonId) byMihonId.set(String(s.mihonId), s);
    if (s.packageName && s.language) byPkgLang.set(`${s.packageName}:${s.language}`, s);
  }
  const stepMap = {
    popular: "popular",
    latest: "latest",
    search: "search",
    series: "details",
    pages: "pages",
    image: "image",
  };
  for (const row of rows) {
    for (const source of row.sources) {
      const smoke = (source.id != null && byMihonId.get(String(source.id)))
        ?? byPkgLang.get(`${row.packageName}:${source.language}`);
      if (!smoke?.steps) continue;
      for (const [engineKey, reportKey] of Object.entries(stepMap)) {
        const stepData = smoke.steps[engineKey];
        if (!stepData) continue;
        const failure = (smoke.failures ?? []).find(f => f.step === engineKey);
        const mapped = mapEngineStep(reportKey, stepData, failure);
        if (mapped) source.checks[reportKey] = mapped;
      }
      source.runtime = "engine-node";
    }
    row.status = aggregate(row);
  }
  return rows;
}

export async function checkWatched(targets, { concurrency = 8, timeoutMs = 15000, perHostMax = 2 } = {}) {
  // Limit individual requests globally AND per hostname so shared hosts/CDNs aren't hammered.
  const cache = new Map();
  const jobs = [];
  function schedule(value, kind) {
    const url = parseUrl(value);
    if (url) url.hash = "";
    const key = `${kind}:${url?.href}`;
    if (!cache.has(key)) {
      const result = {};
      cache.set(key, result);
      jobs.push({
        host: url?.hostname?.toLowerCase() ?? "",
        run: async () => Object.assign(result, await probe(value, kind, timeoutMs)),
      });
    }
    return cache.get(key);
  }
  const rows = targets.map(({ packageName, ext, selectedSources, structure }) => ({
    packageName, versionName: ext?.versionName, versionCode: ext?.versionCode, structure,
    assets: {
      apk: schedule(ext?.resources?.apkUrl, "asset"),
      jar: schedule(ext?.resources?.jarUrl, "asset"),
      icon: schedule(ext?.resources?.iconUrl, "asset"),
    },
    sources: (selectedSources ?? sourcesOf(ext)).map(s => ({
      id: s?.id, name: s?.name, language: s?.language,
      checks: { home: schedule(s?.homeUrl, "home") },
    })),
  }));

  const pending = [...jobs];
  const inFlightByHost = new Map();
  const waiters = [];
  function nextJobIndex() {
    for (let i = 0; i < pending.length; i++) {
      const host = pending[i].host;
      if (!host || (inFlightByHost.get(host) ?? 0) < perHostMax) return i;
    }
    return -1;
  }
  async function worker() {
    for (;;) {
      if (!pending.length) return;
      const idx = nextJobIndex();
      if (idx < 0) {
        await new Promise(resolve => waiters.push(resolve));
        continue;
      }
      const [job] = pending.splice(idx, 1);
      if (job.host) inFlightByHost.set(job.host, (inFlightByHost.get(job.host) ?? 0) + 1);
      try {
        await job.run();
      } finally {
        if (job.host) {
          const left = (inFlightByHost.get(job.host) ?? 1) - 1;
          if (left <= 0) inFlightByHost.delete(job.host);
          else inFlightByHost.set(job.host, left);
        }
        while (waiters.length) waiters.shift()();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));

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

function summarize(rows) {
  const byStatus = Object.fromEntries(priority.map(s => [s, 0]));
  let iconWarnings = 0, sources = 0, skippedHomes = 0;
  for (const row of rows) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    if (row.warnings?.includes("icon_unavailable")) iconWarnings++;
    sources += row.sources.length;
    skippedHomes += row.sources.filter(s => s.checks.home.status === "skipped").length;
  }
  return { total: rows.length, failed: rows.length - (byStatus.ok ?? 0), byStatus, iconWarnings, sources, skippedHomes };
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
  const flags = ["index", "index-url", "watchlist", "out", "limit", "only", "concurrency", "timeout-ms", "languages", "engine-smoke"];
  const { values: args } = parseArgs({ options: Object.fromEntries(flags.map(k => [k, { type: "string" }])) });
  if (!!args.index === !!args["index-url"] || !args.watchlist || !args.out) {
    throw new Error("Usage: healthcheck.mjs (--index <file> | --index-url <url>) --watchlist <file> --out <report.json> [--only <packageName>] [--limit N] [--concurrency N] [--timeout-ms N] [--languages en,fr,all] [--engine-smoke <smoke.json>]");
  }
  const started = Date.now();
  const concurrency = positive(args.concurrency ?? 8, "concurrency", 64);
  const timeoutMs = positive(args["timeout-ms"] ?? 15000, "timeout-ms", 2147483647);
  const limit = args.limit === undefined ? undefined : positive(args.limit, "limit");
  const languages = args.languages ? args.languages.split(",").map(s => s.trim()).filter(Boolean) : undefined;
  const { index, upstreamCommit } = await loadSnapshot(args.index, args["index-url"], timeoutMs);
  const targets = selectWatched(index, readJson(args.watchlist), { only: args.only, limit, languages });
  let { summary, rows } = await checkWatched(targets, { concurrency, timeoutMs });
  if (args["engine-smoke"]) {
    rows = mergeEngineSmoke(rows, readJson(args["engine-smoke"]));
    summary = summarize(rows);
  }
  const report = {
    schemaVersion: 1, generatedAt: new Date().toISOString(), upstreamCommit,
    durationMs: Date.now() - started, concurrency, timeoutMs,
    ...(languages ? { languages } : {}),
    summary, rows,
  };
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
