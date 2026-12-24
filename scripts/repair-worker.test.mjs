import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { readJson } from "./health-lib.mjs";
import { runWorker } from "./repair-worker.mjs";

const here = path => fileURLToPath(new URL(path, import.meta.url));
const fixture = () => readJson(here("./fixtures/repair-report.json"));
const sourceDir = here("./fixtures/extensions-source");
const validator = 'node "' + here("./check-repair.mjs") + '"';
const pkg = fixture().rows[0].packageName;
const file = "src/en/example/src/Example.kt";
const at = day => "2026-12-" + day + "T03:45:00Z";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "worker-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const report = join(dir, "health.json"), history = join(dir, "history.json");
  const evidence = join(dir, "evidence"), out = join(dir, "out.json");
  const args = ["--report", report, "--history", history, "--evidence-dir", evidence, "--out", out];
  const save = value => writeFileSync(report, JSON.stringify(value));
  async function run(rows, day = 24, flags = ["--mock"]) {
    save({ schemaVersion: 1, generatedAt: at(day), rows });
    return runWorker([...args, ...flags]);
  }
  return { args, save, run, evidence, out, history, load: () => readJson(history) };
}

test("offline CLI applies to a copy, reports evidence, saves history and ignores replay", async t => {
  const f = setup(t);
  const input = fixture();
  f.save(input);
  const source = join(sourceDir, file);
  const original = readFileSync(source, "utf8");
  const stdout = execFileSync(process.execPath, [here("./repair-worker.mjs"), ...f.args, "--mock",
    "--source-dir", sourceDir, "--validate-cmd", validator, "--max", "1"], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(stdout), { total: 5, attempts: 1,
    byStatus: { proposed: 1, flagged_challenge: 1, skipped: 2, needs_human: 1 } });
  const result = readJson(f.out);
  assert.deepEqual(result.rows[0].validation, { status: "passed", exitCode: 0 });
  assert.equal(result.rows[0].proposal.edits[0].hunks[0].replace, "article.card");
  assert.equal(readFileSync(source, "utf8"), original);
  assert.deepEqual(readJson(join(f.evidence, pkg, "repair.json")).evidence, result.rows[0].evidence);
  assert.doesNotMatch(JSON.stringify(result), /<article/);
  const before = f.load();
  assert.equal(before[pkg].patchSummary, "Restore the article.card selector");
  assert.equal(before[input.rows[1].packageName].sources["102"].flag, "challenge");
  for (const day of [24, 23]) {
    const replay = await f.run(input.rows, day);
    assert.deepEqual(replay.summary, { total: 5, attempts: 0, byStatus: { skipped: 5 } });
    assert.deepEqual(f.load(), before);
  }
  assert.equal((await f.run(input.rows, 25)).summary.attempts, 0);
  assert.equal(f.load()[input.rows[1].packageName].sources["102"].flag, "needs-browser");
});

test("dry run never changes evidence or history, live preview never calls provider", async t => {
  const f = setup(t);
  const { rows } = fixture();
  const live = await f.run(rows, 24, ["--dry-run"]);
  assert.equal(live.summary.attempts, 0);
  assert.match(live.rows[0].reason, /eligible/);
  const simulated = await f.run(rows, 24, ["--mock", "--dry-run"]);
  assert.equal(simulated.rows[0].status, "proposed");
  assert.equal(simulated.rows[0].validation.status, "not_run");
  assert.ok(existsSync(f.out));
  assert.ok(!existsSync(f.history) && !existsSync(f.evidence));
});

test("validation failures stop after two nights, partial checks cannot reset the incident", async t => {
  const f = setup(t);
  const row = fixture().rows[0];
  const flags = ["--mock", "--source-dir", sourceDir, "--validate-cmd", 'node -e "process.exit(4)"'];
  const first = await f.run([row], 20, flags);
  assert.equal(first.rows[0].status, "failed");
  assert.equal(first.rows[0].validation.exitCode, 4);
  f.save({ schemaVersion: 1, generatedAt: "2026-12-20T23:59:59Z", rows: [row] });
  assert.equal((await runWorker([...f.args, ...flags])).summary.attempts, 0);
  assert.equal((await f.run([row], 21, flags)).rows[0].status, "needs_human");
  const passing = structuredClone(row);
  passing.status = "ok";
  const checks = passing.sources[0].checks;
  delete checks.popular;
  await f.run([passing], 22);
  checks.home.status = "skipped";
  await f.run([passing], 23);
  assert.equal((await f.run([row], 24, flags)).summary.attempts, 0);
  assert.equal(f.load()[pkg].attempts, 2);
  checks.home.status = "ok";
  checks.popular = { status: "ok", fixtureId: "popular-en" };
  await f.run([passing], 25);
  const recovered = f.load()[pkg];
  assert.equal(recovered.attempts, 0);
  assert.equal(recovered.firstFailureDate, "2026-12-20");
  assert.equal(recovered.lastFailureDate, "2026-12-24");
  delete row.sources[0].checks.popular.previouslyPassed;
  assert.equal((await f.run([row], 26)).rows[0].status, "proposed");
});

test("hidden challenges, infrastructure, broken assets and unverified parsing do not invoke the model", async t => {
  const f = setup(t);
  const changes = [
    r => { r.sources.push({ id: "other", checks: { home: { status: "challenge_suspected" } } }); },
    r => { r.assets.jar.status = "dead_link"; },
    r => { r.sources[0].checks.popular.kind = "image"; },
    r => { delete r.sources[0].checks.popular.previouslyPassed; },
    r => { r.sources[0].checks.home.status = "timeout"; },
    r => { r.sources[0].checks.popular.code = 429; },
    r => { r.sources[0].checks.popular.url = "http://127.0.0.1/"; },
    r => { r.sources[0].checks.popular.kind = "challenge"; },
  ];
  const rows = changes.map((change, i) => {
    const row = fixture().rows[0];
    row.packageName += i;
    change(row);
    return row;
  });
  const report = await f.run(rows);
  assert.equal(report.summary.attempts, 0);
  assert.deepEqual(report.rows.map(r => r.status), ["flagged_challenge", "needs_human", "skipped",
    "needs_human", "skipped", "skipped", "needs_human", "flagged_challenge"]);
  assert.equal(f.load()[pkg + "0"].sources.other.flag, "challenge");
  assert.ok(!existsSync(f.evidence));
});

test("three distinct failing nights require confirmation and only mark the affected ID dead", async t => {
  const f = setup(t);
  const rows = ["confirmedDead", "confirmedReplacementUrl", null].map((field, i) => {
    const row = fixture().rows[2];
    row.packageName = pkg + i;
    if (field) row.sources[0].checks.home[field] = i ? "https://new.test/" : true;
    row.sources.push(fixture().rows[4].sources[0]);
    return row;
  });
  for (const day of [21, 21, 22]) assert.equal((await f.run(rows, day)).summary.attempts, 0);
  const result = await f.run(rows, 23);
  assert.deepEqual(result.rows.map(r => r.status), ["needs_human", "proposed", "needs_human"]);
  assert.deepEqual(result.rows[1].proposal.edits[0].hunks, [{ search: "https://gone.test/", replace: "https://new.test/" }]);
  const history = f.load();
  assert.equal(history[pkg + "0"].sources["103"].flag, "dead");
  assert.equal(history[pkg + "0"].sources["104"].flag, "none");
  assert.equal(history[pkg + "2"].sources["103"].flag, "none");
});

test("cap actionable packages across reports and accept selector-based structure, empty and image failures", async t => {
  const f = setup(t);
  const rows = Array.from({ length: 8 }, (_, i) => {
    const row = fixture().rows[0];
    row.packageName += i;
    Object.assign(row.sources[0].checks.popular, { kind: ["structure", "empty", "image"][i] ?? "parse", selectorDrift: true });
    return row;
  });
  const first = await f.run(rows.slice(0, 3), 24, ["--mock", "--max", "2"]);
  assert.equal(first.summary.attempts, 2);
  assert.equal(first.rows[2].status, "skipped");
  f.save({ schemaVersion: 1, generatedAt: "2026-12-24T05:00:00Z", rows });
  const second = await runWorker([...f.args, "--mock", "--max", "100"]);
  assert.equal(second.summary.attempts, 3);
  assert.equal(second.rows[2].status, "proposed");
});

function provider(t, html, content) {
  const env = { LLM_BASE_URL: "https://model.test/v1/", LLM_MODEL: "test-model", LLM_API_KEY: "private-token",
    LLM_REQUEST_MAX_CENTS: "300" };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before == null) delete process.env[key]; else process.env[key] = before; });
  }
  t.mock.method(https, "request", (url, opts, respond) => {
    const req = new EventEmitter();
    req.end = () => respond(Object.assign(Readable.from([Buffer.from(html)]), { statusCode: 200, headers: {} }));
    return req;
  });
  return t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(url, "https://model.test/v1/chat/completions");
    assert.equal(opts.headers.Authorization, "Bearer private-token");
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  });
}

const html = '<article class="card">Example</article>'.repeat(6) + "<script>private-text</script>";
test("OpenAI-compatible request uses compact outlines and relevant Kotlin, respects daily reservation", async t => {
  const f = setup(t);
  const call = provider(t, html, JSON.stringify({ summary: "Change selector",
    edits: [{ path: file, hunks: [{ search: "article.old", replace: "article.card" }] }] }));
  const rows = fixture().rows.slice(0, 1);
  rows.push({ ...rows[0], packageName: pkg + "2" });
  const output = await f.run(rows, 24, ["--source-dir", sourceDir, "--validate-cmd", validator]);
  assert.equal(output.rows[0].status, "proposed");
  assert.equal(output.rows[0].validation.status, "passed");
  assert.match(output.rows[1].reason, /budget/);
  assert.equal(call.mock.callCount(), 1);
  const body = JSON.parse(call.mock.calls[0].arguments[1].body);
  assert.deepEqual(body.messages.map(m => m.role), ["system", "user"]);
  assert.equal(body.response_format.type, "json_object");
  assert.match(body.messages[1].content, /article\.old/);
  assert.match(body.messages[1].content, /article\.card/);
  assert.doesNotMatch(JSON.stringify([body, output, f.load()]), /private-token|private-text|<article/);
});

test("challenge encountered while gathering evidence aborts before the chat request", async t => {
  const f = setup(t);
  const call = provider(t, "<title>Just a moment...</title>", "");
  const output = await f.run([fixture().rows[0]], 24, []);
  assert.equal(output.rows[0].status, "flagged_challenge");
  assert.equal(f.load()[pkg].sources["101"].flag, "challenge");
  assert.equal(call.mock.callCount(), 0);
});

for (const [label, content, status] of [
  ["non-JSON", "invalid private-text", "failed"],
  ["abstention", '{"summary":"No evidence","edits":[]}', "needs_human"],
  ["scope violation", '{"summary":"Fix","edits":[{"path":"../bad.kt","content":"bad"}]}', "needs_human"],
]) {
  test("model " + label + " never becomes a proposal", async t => {
    const f = setup(t);
    provider(t, html, content);
    const output = await f.run([fixture().rows[0]], 24, []);
    assert.equal(output.rows[0].status, status);
    assert.equal(output.rows[0].proposal, null);
    assert.equal(output.summary.attempts, 1);
    assert.doesNotMatch(JSON.stringify(output), /private-text/);
  });
}

test("malformed reports, history, paths and flags fail before mutation", async t => {
  const f = setup(t);
  const row = fixture().rows[0];
  await assert.rejects(f.run([row, row]), /duplicate/);
  row.sources[0].id = "__proto__";
  await assert.rejects(f.run([row]), /source/);
  f.save({ ...fixture(), completed: false });
  await assert.rejects(runWorker(f.args), /complete/);
  for (const flags of [["--max", "0"], ["--validate-cmd", "false"], ["--out", f.history]]) {
    await assert.rejects(runWorker([...f.args, ...flags]));
  }
  writeFileSync(f.history, "[]");
  await assert.rejects(f.run(fixture().rows), /history/);
  assert.deepEqual(f.load(), []);
  assert.ok(!existsSync(f.out));
});
