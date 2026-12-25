#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { displayUrl, extensions, parseUrl, probe, readJson } from "./health-lib.mjs";

// Extract a small, inert outline rather than trying to make arbitrary HTML safe to render.
function label(fragment = "") {
  return fragment.replace(/<[^>]*>/g, " ").replace(/&(?:amp|nbsp);/gi, " ")
    .replace(/https?:\/\/\S+|\S+@\S+|[\w-]{32,}/gi, "[redacted]")
    .replace(/[<>\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, 120);
}

function extractJsonEvidence(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const entries = [];
  function describe(value, path) {
    if (entries.length >= 20) return;
    if (Array.isArray(value)) {
      entries.push({ selector: path || "$", count: value.length });
      if (value.length && value[0] && typeof value[0] === "object" && !Array.isArray(value[0])) {
        const keys = Object.keys(value[0]).slice(0, 8).map(k => k.slice(0, 32));
        entries.push({ selector: `${path || "$"}[0]{${keys.join(",")}}`, count: keys.length });
      }
    } else if (value && typeof value === "object") {
      for (const key of Object.keys(value).slice(0, 10)) {
        const safe = key.slice(0, 32);
        const child = path ? `${path}.${safe}` : safe;
        if (Array.isArray(value[key]) || (value[key] && typeof value[key] === "object")) {
          describe(value[key], child);
        } else {
          entries.push({ selector: child, count: 1 });
        }
        if (entries.length >= 20) break;
      }
    }
  }
  describe(parsed, "");
  return { title: "JSON response", candidateLists: entries.slice(0, 20), links: [], browse: null };
}

export function extractEvidence(body, base) {
  const trimmed = String(body ?? "").trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const jsonOutline = extractJsonEvidence(trimmed);
    if (jsonOutline) return jsonOutline;
  }
  const html = body.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|form|iframe|noscript|svg|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  const title = label(html.match(/<title\b[^>]*>([^<]{0,512})/i)?.[1]);
  const counts = new Map();
  const links = new Map();
  let browse = null;
  for (const tag of html.matchAll(/<(article|section|div|ul|ol|li|a|h[1-4])\b([^<>]{0,2048})>/gi)) {
    const [, name, attrs] = tag;
    const classes = attrs.match(/\sclass\s*=\s*["']([\w\s:/\[\].-]{1,200})["']/i)?.[1].trim().split(/\s+/) ?? [];
    const selector = [name.toLowerCase(), ...classes.filter(c => c && c.length < 32).slice(0, 3)].join(".");
    counts.set(selector, (counts.get(selector) ?? 0) + 1);
    if (name.toLowerCase() !== "a" || !base) continue;
    const href = attrs.match(/\shref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'>]+))/i)?.slice(1).find(Boolean);
    if (!href || href.startsWith("#") || !URL.canParse(href, base)) continue;
    const url = parseUrl(new URL(href.replace(/&amp;/gi, "&"), base));
    if (!url || url.origin !== base.origin || url.pathname.length > 200 || /[\w-]{32,}|(?:login|logout|token|auth|account|reset|delete)/i.test(url.pathname)) continue;
    const start = tag.index + tag[0].length;
    const text = label(html.slice(start, start + 240).split(/<\/a\s*>/i)[0]);
    const path = displayUrl(url);
    if (links.size < 25 && !links.has(path)) links.set(path, { url: path, text });
    // Only follow a real navigation link. Never submit a form or guess an endpoint.
    const popular = /\/(?:popular|browse|popular-manga|most-popular|populaires?|catalogue)\/?$/i.test(url.pathname);
    const order = /^\?(?:order|sort|orderBy)=(?:popular|popularity|views)$/i.test(url.search);
    if (!browse && ((popular && !url.search) || order) && url.href !== base.href) {
      url.hash = "";
      browse = url;
    }
  }
  const candidateLists = [...counts].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).slice(0, 20)
    .map(([selector, count]) => ({ selector, count }));
  return { title, candidateLists, links: [...links.values()], browse };
}

async function main() {
  const { values: { pkg, index, out = "health/evidence" } } = parseArgs({
    options: { pkg: { type: "string" }, index: { type: "string" }, out: { type: "string" } },
  });
  if (!pkg || !/^[\w]+(?:\.[\w]+)*$/.test(pkg) || !index) {
    throw new Error("Usage: fetch-evidence.mjs --pkg <packageName> --index <file> [--out health/evidence]");
  }
  const matches = extensions(readJson(index)).filter(e => e?.packageName === pkg);
  if (matches.length !== 1 || !Array.isArray(matches[0].sources) || !matches[0].sources.length) {
    throw new Error("Expected one matching package with sources");
  }
  const dir = basename(resolve(out)) === pkg ? out : join(out, pkg);
  mkdirSync(dir, { recursive: true });
  const pages = [];
  const fetched = new Map();
  async function collect(value, step, origin) {
    const url = parseUrl(value);
    if (url) url.hash = "";
    if (fetched.has(url?.href)) return fetched.get(url?.href);
    const { body = "", ...check } = await probe(value, "home", 15000, { evidence: true, origin });
    const base = parseUrl(check.finalUrl ?? check.url);
    const { browse, ...outline } = extractEvidence(body, base);
    const file = `${pages.length + 1}-${step}.txt`;
    const page = { ...check, ...outline, file };
    const lines = [check.url, `${check.status} ${check.code ?? check.error ?? ""}`, outline.title,
      "", "Repeated elements:", ...outline.candidateLists.map(c => `${c.count} × ${c.selector}`),
      "", "Same-origin links:", ...outline.links.map(l => `${l.text}\t${l.url}`)];
    writeFileSync(join(dir, file), lines.join("\n") + "\n");
    pages.push(page);
    const result = { file, browse: check.status === "ok" ? browse : null };
    fetched.set(url?.href, result);
    return result;
  }
  const sources = [];
  for (const source of matches[0].sources) {
    const home = await collect(source?.homeUrl, "home");
    const entry = { id: source?.id, language: source?.language, home: home.file };
    if (home.browse) entry.browse = (await collect(home.browse.href, "browse", home.browse.origin)).file;
    sources.push(entry);
  }
  const summary = { packageName: pkg, generatedAt: new Date().toISOString(), sources, pages };
  writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(`${sources.length} source(s), ${pages.length} distinct page(s): ${dir}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
