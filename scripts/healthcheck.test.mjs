import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import { classifyHome, probe } from "./health-lib.mjs";
import { aggregate, checkWatched, selectWatched } from "./healthcheck.mjs";
import { extractEvidence } from "./fetch-evidence.mjs";

const normal = "<article>Chapter 1</article>".repeat(10);

test("challenge status and interstitials take precedence over tiny/error pages", () => {
  assert.equal(classifyHome(403, ""), "challenge_suspected");
  assert.equal(classifyHome(503, ""), "http_error");
  assert.equal(classifyHome(503, "", { server: "cloudflare" }), "challenge_suspected");
  assert.equal(classifyHome(202, ""), "challenge_suspected");
  assert.equal(classifyHome(202, normal, { "x-amzn-waf-action": "challenge" }), "challenge_suspected");
  for (const marker of ["<title>Just a moment...</title>", "DDoS-Guard", "Verify you are human",
    "Please solve the CAPTCHA", "Captcha required", "<div class='h-captcha'>", "/cdn-cgi/challenge-platform/", "_cf_chl_opt"]) {
    assert.equal(classifyHome(200, marker), "challenge_suspected", marker);
  }
  assert.equal(classifyHome(200, normal + "cdn.cloudflare.com"), "ok");
  // Healthy full-size page with an embedded captcha widget should not false-positive.
  assert.equal(classifyHome(200, "<main>" + normal + "</main><div class='g-recaptcha'></div>"), "ok");
});

test("detect parking pages without treating ordinary HTTP errors as parked", () => {
  for (const body of ["   ", "<html></html>", normal + "This domain is for sale", normal + "BUY THIS DOMAIN"]) {
    assert.equal(classifyHome(200, body), "parked_or_empty");
  }
  assert.equal(classifyHome(404, ""), "http_error");
  assert.equal(classifyHome(500, normal), "http_error");
  assert.equal(classifyHome(200, normal), "ok");
});

test("roll up failures deterministically across assets and all source checks", () => {
  const ok = { status: "ok" };
  const row = { structure: ok, assets: { apk: ok, jar: ok, icon: { status: "dead_link" } },
    sources: [{ checks: { home: ok } }, { checks: { home: { status: "skipped" } } }] };
  assert.equal(aggregate(row), "ok");
  const checks = row.sources[1].checks;
  checks.home = { status: "challenge_suspected" };
  assert.equal(aggregate(row), "challenge_suspected");
  checks.search = { status: "timeout" };
  assert.equal(aggregate(row), "timeout");
  checks.home.status = "http_error";
  assert.equal(aggregate(row), "http_error");
  for (const status of ["dns_error", "parked_or_empty"]) {
    checks.home.status = status;
    assert.equal(aggregate(row), "dead_link");
  }
  checks.home = ok;
  row.assets.jar = { status: "dead_link" };
  assert.equal(aggregate(row), "dead_link");
  row.structure = { status: "invalid_structure" };
  assert.equal(aggregate(row), "invalid_structure");
});

const ext = {
  name: "Test", packageName: "en.test", versionCode: "100",
  resources: { apkUrl: "https://test.example/a.apk", jarUrl: "https://test.example/a.jar" },
  sources: ["fr", "en"].map(language => ({ id: language, name: "Test", language, homeUrl: "https://test.example" })),
};

test("object watchlist, missing packages, --only before --limit, global duplicate IDs", () => {
  const index = { extensionList: { extensions: [ext, { ...ext, packageName: "other" }] } };
  const watch = [{ packageName: "gone" }, { packageName: "en.test" }];
  const rows = selectWatched(index, watch);
  assert.equal(rows.length, 2);
  assert.match(rows[0].structure.errors[0], /missing from index/);
  assert.match(rows[1].structure.errors[0], /duplicate id/);
  const [selected] = selectWatched([ext], { packageNames: ["gone", "en.test"] }, { only: "en.test", limit: 1 });
  assert.equal(selected.structure.status, "ok");
  assert.throws(() => selectWatched([ext], watch, { only: "typo" }), /watchlist/);
});

test("malformed rows are reported without aborting the run", async () => {
  const targets = selectWatched([{ packageName: "bad", versionCode: 0, sources: [null] }], ["bad", "missing"]);
  const { summary, rows } = await checkWatched(targets);
  assert.equal(summary.byStatus.invalid_structure, 2);
  assert.equal(rows[0].sources[0].checks.home.status, "invalid_structure");
});

function stubHttps(t, handler) {
  const requests = [];
  t.mock.method(https, "request", (url, options, respond) => {
    const req = new EventEmitter();
    requests.push({ url, ...options });
    req.end = () => {
      const { code, body = "", headers = {}, error } = handler(url, options);
      if (error) return req.emit("error", Object.assign(new Error(error), { code: error }));
      respond(Object.assign(Readable.from([Buffer.from(body)]), { statusCode: code, headers }));
    };
    return req;
  });
  return requests;
}

test("fallback uses one ranged GET; homes are deduplicated, bounded and excluded from report bodies", async t => {
  const calls = stubHttps(t, (url, opts) => {
    if (url.pathname === "/a.apk") return { code: opts.method === "HEAD" ? 405 : 206 };
    return { code: 200, body: normal.repeat(500) };
  });
  const report = await checkWatched(selectWatched([ext], [ext.packageName]));
  const [row] = report.rows;
  assert.equal(row.status, "ok");
  assert.equal(report.summary.iconWarnings, 1);
  assert.equal(row.assets.apk.code, 206);
  assert.equal(calls.filter(c => c.url.pathname === "/").length, 1);
  assert.equal(calls.find(c => c.headers.Range).headers.Range, "bytes=0-0");
  assert.equal(row.sources[0].checks.home.sampleBytes, 65536);
  assert.doesNotMatch(JSON.stringify(report), /Chapter 1/);
});

test("ignore local sources; stop redirects to private addresses; classify network errors", async t => {
  const calls = stubHttps(t, url => url.pathname === "/" ? { code: 302, headers: { location: "https://[::1]/" } } : { error: url.pathname.slice(1) });
  for (const value of ["smb://127.0.0.1", "http://localhost:3000", "https://169.254.169.254/"]) {
    assert.equal((await probe(value, "home", 500)).status, "skipped");
  }
  assert.equal((await probe("https://test.example", "home", 500)).status, "http_error");
  assert.equal(calls.length, 1);
  assert.equal((await probe("https://test.example/ENOTFOUND", "home", 500)).status, "dns_error");
  assert.equal((await probe("https://test.example/ETIMEDOUT", "home", 500)).status, "timeout");
});

test("evidence keeps useful repeated elements and same-origin navigation, drops active content and queries", () => {
  const result = extractEvidence(`<title>Example</title><script>secret</script><form><a href='/secret'>Login</a></form>
    <a href='https://outside.example/browse'>secret</a><a href='/popular'>Popular</a>
    <li class="item"><a href='/series?token=secret'>One</a></li><li class="item">Two</li>`, new URL("https://test.example/"));
  assert.equal(result.title, "Example");
  assert.equal(result.browse.href, "https://test.example/popular");
  assert.ok(result.candidateLists.some(c => c.selector === "li.item" && c.count === 2));
  assert.equal(result.links.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /secret|outside\.example/);
});
