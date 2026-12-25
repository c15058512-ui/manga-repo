import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractEvidence } from "./fetch-evidence.mjs";
import { mergeEngineSmoke } from "./healthcheck.mjs";
import { triage } from "./repair-triage.mjs";

const checkRepair = fileURLToPath(new URL("./check-repair.mjs", import.meta.url));

test("check-repair rejects disallowed APIs in proposed Kotlin edits", t => {
  const dir = mkdtempSync(join(tmpdir(), "check-repair-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badPath = "src/en/example/src/Example.kt";
  const target = join(dir, badPath);
  execFileSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(join(dir, "src/en/example/src"))}, { recursive: true })`]);
  writeFileSync(target, "package eu.kanade.tachiyomi.extension.en.example\nval x = Runtime.getRuntime().exec(\"id\")\n");
  assert.throws(
    () => execFileSync(process.execPath, [checkRepair], { cwd: dir, env: { ...process.env, REPAIR_FILES: JSON.stringify([badPath]) }, stdio: "pipe" }),
    /Disallowed API/,
  );
});

test("triage allows actionable sibling source even when another source is flagged dead or needs-browser", () => {
  const entry = {
    attempts: 0,
    sources: {
      deadSrc: { flag: "dead", attempts: 0, consecutiveFailedNights: 3 },
      activeSrc: { flag: "none", attempts: 0, consecutiveFailedNights: 0 },
    },
  };
  const row = {
    packageName: "eu.kanade.tachiyomi.extension.all.multi",
    status: "http_error",
    sources: [
      { id: "deadSrc", checks: { home: { status: "dead_link", code: 404, url: "https://dead.example/" } } },
      {
        id: "activeSrc",
        checks: {
          home: { status: "ok", code: 200, url: "https://live.example/" },
          popular: { status: "http_error", kind: "parse", code: 200, url: "https://live.example/top", fixtureId: "p1", previouslyPassed: true },
        },
      },
    ],
  };
  const decision = triage(row, entry, "2026-12-25T03:45:00Z");
  assert.equal(decision.candidate?.sourceId, "activeSrc");
});

test("extractEvidence summarizes JSON responses and Tailwind class names", () => {
  const json = extractEvidence(JSON.stringify({ data: [{ id: "1", attributes: {} }], total: 10 }), new URL("https://api.example/"));
  assert.equal(json.title, "JSON response");
  assert.ok(json.candidateLists.some(c => c.selector === "data" && c.count === 1));

  const tw = extractEvidence('<div class="md:grid-cols-2 w-[100px]"></div><div class="md:grid-cols-2 w-[100px]"></div>', new URL("https://site.example/"));
  assert.ok(tw.candidateLists.some(c => c.selector.includes("md:grid-cols-2") && c.count === 2));
});

test("mergeEngineSmoke attaches runtime checks by mihonId", () => {
  const rows = [{
    packageName: "eu.kanade.tachiyomi.extension.all.mangadex",
    status: "ok",
    structure: { status: "ok", errors: [] },
    assets: { apk: { status: "ok" }, jar: { status: "ok" }, icon: { status: "ok" } },
    sources: [{ id: "2499283573021220255", name: "MangaDex", language: "en", checks: { home: { status: "ok" } } }],
  }];
  mergeEngineSmoke(rows, {
    sources: [{
      id: "en-mangadex",
      mihonId: "2499283573021220255",
      packageName: "eu.kanade.tachiyomi.extension.all.mangadex",
      language: "en",
      steps: {
        popular: { ok: true, count: 20 },
        image: { ok: false },
      },
      failures: [{ step: "image", kind: "image", message: "HTTP 404", status: 404 }],
    }],
  });
  assert.equal(rows[0].sources[0].checks.popular.status, "ok");
  assert.equal(rows[0].sources[0].checks.image.status, "http_error");
  assert.equal(rows[0].status, "http_error");
});
