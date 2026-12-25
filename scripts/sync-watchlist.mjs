#!/usr/bin/env node
// Compare or refresh watchlist.fr-en.json against a published index.json.
// Usage:
//   node scripts/sync-watchlist.mjs --index <index.json> --watchlist <watchlist.fr-en.json> [--languages en,fr,all] [--check | --write]
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { extensions, localOnly, parseUrl, readJson } from "./health-lib.mjs";

export function diffWatchlist(index, watchlist, languages = ["en", "fr", "all"]) {
  const langSet = new Set(languages.map(l => l.toLowerCase()));
  const list = extensions(index);
  const eligible = [];
  for (const ext of list) {
    const sources = Array.isArray(ext?.sources) ? ext.sources : [];
    const matching = sources.filter(s => langSet.has(String(s?.language ?? "").toLowerCase()));
    if (!matching.length) continue;
    const allLocal = matching.every(s => {
      const u = parseUrl(s?.homeUrl);
      return u && (u.protocol === "smb:" || localOnly(u));
    });
    if (allLocal) continue;
    eligible.push({
      packageName: ext.packageName,
      name: ext.name,
      versionName: ext.versionName,
      sourceCount: matching.length,
      languages: [...new Set(matching.map(s => String(s.language).toLowerCase()))].sort(),
      contentWarning: ext.contentWarning ?? "unknown",
    });
  }
  const existing = new Set((Array.isArray(watchlist) ? watchlist : watchlist?.packageNames ?? [])
    .map(e => (typeof e === "string" ? e : e?.packageName)));
  const current = new Set(eligible.map(e => e.packageName));
  const added = eligible.filter(e => !existing.has(e.packageName)).map(e => e.packageName).sort();
  const removed = [...existing].filter(name => !current.has(name)).sort();
  return { added, removed, eligible };
}

function main() {
  const { values } = parseArgs({
    options: {
      index: { type: "string" },
      watchlist: { type: "string" },
      languages: { type: "string" },
      check: { type: "boolean" },
      write: { type: "boolean" },
    },
  });
  if (!values.index || !values.watchlist || (values.check && values.write)) {
    console.error("Usage: sync-watchlist.mjs --index <index.json> --watchlist <file> [--languages en,fr,all] [--check | --write]");
    process.exit(2);
  }
  const languages = (values.languages ?? "en,fr,all").split(",").map(s => s.trim()).filter(Boolean);
  const { added, removed, eligible } = diffWatchlist(readJson(values.index), readJson(values.watchlist), languages);
  console.log(JSON.stringify({ total: eligible.length, added: added.length, removed: removed.length, addedPackages: added.slice(0, 20), removedPackages: removed.slice(0, 20) }, null, 2));
  if (values.write) {
    const out = { generatedAt: new Date().toISOString(), languages, packageNames: eligible.map(e => e.packageName).sort() };
    writeFileSync(values.watchlist, JSON.stringify(out, null, 2) + "\n");
  }
  if (values.check && (added.length || removed.length)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
