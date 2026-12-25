// Shared public-web probes for health reports and evidence collection (Node 20+).
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export const readJson = path => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));

export function extensions(index) {
  const list = Array.isArray(index) ? index : index?.extensionList?.extensions;
  if (!Array.isArray(list) || !list.length) throw new Error("Missing or empty extension list");
  return list;
}

export function parseUrl(value) {
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url;
  } catch { /* malformed */ }
  return null;
}

export function displayUrl(url) {
  return url ? `${url.protocol}//${url.host}${url.pathname}` : null;
}

// The index includes user-hosted sources. Never contact the runner's own network,
// including via DNS or a redirect. Filter the addresses used by the socket itself.
const blocked = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
  ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16],
  ["192.0.0.0", 24], ["198.18.0.0", 15], ["224.0.0.0", 3]]) blocked.addSubnet(address, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function privateAddress(address) {
  if (isIP(address) === 6) return !globalV6.check(address, "ipv6") || /^2002:|^2001:0*:/i.test(address);
  return isIP(address) === 4 && blocked.check(address);
}

export function localOnly(url) {
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
  return /(^|\.)(localhost|local)$/i.test(host) || privateAddress(host);
}

export function publicLookup(host, options, callback) {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const allowed = addresses.filter(a => !privateAddress(a.address));
    if (!allowed.length) return callback(new Error("No public address"));
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

const headers = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
  "Accept-Encoding": "gzip, deflate, br",
};

function decodeStream(res) {
  const encoding = String(res.headers?.["content-encoding"] ?? "").split(",")[0].trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return res.pipe(createGunzip());
  if (encoding === "deflate") return res.pipe(createInflate());
  if (encoding === "br") return res.pipe(createBrotliDecompress());
  return res;
}

function parseRetryAfter(value) {
  if (value == null) return undefined;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const ms = Date.parse(raw);
  if (Number.isFinite(ms)) return Math.max(0, Math.ceil((ms - Date.now()) / 1000));
  return undefined;
}

// One deadline covers DNS, redirects, any HEAD fallback, and the response body.
export async function request(url, signal, { method = "GET", maxBytes = 0, range = false, origin } = {}) {
  for (let hop = 0; hop <= 5; hop++) {
    if (!url || !["https:", "http:"].includes(url.protocol) || localOnly(url) || (origin && url.origin !== origin)) {
      throw new Error("Unsupported or non-public destination");
    }
    const client = url.protocol === "https:" ? https : http;
    const reqHeaders = range ? { ...headers, Range: "bytes=0-0", "Accept-Encoding": "identity" }
      : method === "HEAD" ? { ...headers, "Accept-Encoding": "identity" } : headers;
    const res = await new Promise((resolve, reject) => {
      const req = client.request(url, {
        method, signal, lookup: publicLookup,
        headers: reqHeaders,
      }, resolve);
      req.on("error", reject);
      req.end();
    });
    const code = res.statusCode;
    const resHeaders = res.headers ?? {};
    if ([301, 302, 303, 307, 308].includes(code) && resHeaders.location) {
      res.destroy();
      url = parseUrl(new URL(resHeaders.location, url));
      continue;
    }
    const chunks = [];
    let size = 0;
    if (maxBytes) {
      const stream = decodeStream(res);
      try {
        for await (const chunk of stream) {
          const part = chunk.subarray(0, maxBytes - size);
          chunks.push(part);
          size += part.length;
          if (size === maxBytes) break;
        }
      } finally {
        if (stream !== res) stream.destroy();
        res.destroy();
      }
    } else if (method === "HEAD") res.resume();
    else res.destroy(); // A server may ignore Range and return the entire APK.
    return { code, url, size, headers: resHeaders, body: Buffer.concat(chunks).toString("utf8") };
  }
  throw new Error("Too many redirects");
}

const strongChallengeMarkers = [
  /just a moment\s*(?:\.{3}|…|<|$)|cf[-_]chl|\/cdn-cgi\/challenge-platform|cloudflare (?:ray id|challenge)|ddos[- ]guard/i,
  /checking your browser|verify (?:that )?you are human|(?:complete|solve|enter) (?:the |a )?captcha|captcha (?:required|verification|challenge)/i,
  /<title[^>]*>[^<]*(?:captcha|cloudflare)|attention required!\s*\|\s*cloudflare/i,
];
const widgetMarkers = /(?:g-recaptcha|h-captcha|cf-turnstile)\b/i;
const parkedMarkers = /(?:domain(?: name)?|website) (?:is |may be )?(?:available )?for sale|buy this domain|this domain (?:has expired|is parked)|sedoparking\.com|domain parking/i;

function hasChallengeHeaders(resHeaders = {}) {
  const cfMitigated = String(resHeaders["cf-mitigated"] ?? "").toLowerCase();
  const wafAction = resHeaders["x-amzn-waf-action"];
  const server = String(resHeaders.server ?? "");
  return cfMitigated === "challenge" || Boolean(wafAction) || /cloudflare|ddos-guard/i.test(server);
}

function matchesChallengeBody(body) {
  if (strongChallengeMarkers.some(marker => marker.test(body))) return true;
  // Embedded comment/login captchas appear on healthy full-size pages.
  return widgetMarkers.test(body) && body.length < 16384 && !/<(?:main|article|nav)\b/i.test(body);
}

export function classifyHome(code, body = "", resHeaders = {}) {
  const cfMitigated = String(resHeaders["cf-mitigated"] ?? "").toLowerCase();
  const wafAction = resHeaders["x-amzn-waf-action"];
  if (cfMitigated === "challenge" || Boolean(wafAction)) return "challenge_suspected";
  if (code === 202 && body.trim().length < 128) return "challenge_suspected";
  if (code === 403) return "challenge_suspected";
  if (code === 503) {
    return hasChallengeHeaders(resHeaders) || matchesChallengeBody(body) ? "challenge_suspected" : "http_error";
  }
  if (matchesChallengeBody(body)) return "challenge_suspected";
  if (code < 200 || code >= 300) return "http_error";
  if (body.trim().length < 128 || parkedMarkers.test(body)) {
    return "parked_or_empty";
  }
  return "ok";
}

function failure(error, signal) {
  const cause = error.errors?.[0] ?? error;
  if (signal.aborted || cause.code === "ETIMEDOUT") return { status: "timeout", error: "Request timed out" };
  const dns = ["ENOTFOUND", "EAI_AGAIN", "ENODATA"].includes(cause.code);
  return { status: dns ? "dns_error" : "http_error", error: String(cause.code ?? cause.message).slice(0, 120) };
}

export async function probe(value, kind, timeoutMs, { evidence = false, origin } = {}) {
  const url = parseUrl(value);
  const result = { url: displayUrl(url) };
  const home = kind === "home";
  if (home && url && (localOnly(url) || url.protocol === "smb:")) {
    return { ...result, status: "skipped", error: "Local or user-configured source" };
  }
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    return { ...result, status: "invalid_structure", error: "Missing or invalid HTTP(S) URL" };
  }
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    let response;
    if (home) {
      response = await request(url, signal, { maxBytes: evidence ? 256 * 1024 : 64 * 1024, origin });
      result.status = classifyHome(response.code, response.body, response.headers);
      result.sampleBytes = response.size;
      if (evidence) result.body = response.body;
    } else {
      result.method = "HEAD";
      response = await request(url, signal, { method: "HEAD" });
      if ([403, 405, 501].includes(response.code)) {
        result.headCode = response.code;
        result.method = "GET";
        response = await request(url, signal, { range: true });
      }
      if (response.code === 200 || (result.headCode && response.code === 206)) {
        result.status = "ok";
      } else if (response.code === 429 || response.code === 503) {
        result.status = "http_error";
      } else {
        result.status = "dead_link";
      }
    }
    result.code = response.code;
    if (response.code === 429 || response.code === 503) {
      const retryAfter = parseRetryAfter(response.headers?.["retry-after"]);
      if (retryAfter !== undefined) result.retryAfter = retryAfter;
    }
    if (displayUrl(response.url) !== result.url) result.finalUrl = displayUrl(response.url);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    delete result.body;
    return { ...result, ...failure(error, signal) };
  }
}
