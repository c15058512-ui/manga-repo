import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extensions, readJson } from "./health-lib.mjs";
import { stagePatch } from "./publish-patch.mjs";

const publish = fileURLToPath(new URL("./publish-patch.mjs", import.meta.url));
const overlay = fileURLToPath(new URL("./apply-overlay.mjs", import.meta.url));
const pkg = "eu.kanade.tachiyomi.extension.en.example";
const release = "https://github.com/org/repo/releases/download/fix-102";
const args = {
  index: "index.json", pkg, "version-code": "102", "version-name": "1.6.1-fix1",
  "apk-url": `${release}/example.apk`, "jar-url": `${release}/example.jar`,
  note: "Restore chapter links", date: "2026-12-23", "upstream-sha": "ab".repeat(20),
  "release-repo": "org/repo",
};
const upstream = {
  packageName: pkg, name: "Example", versionCode: "100",
  resources: { iconUrl: "https://example.test/icon.png", apkUrl: "https://upstream.test/e.apk", jarUrl: "https://upstream.test/e.jar" },
  sources: [{ id: "1001", name: "Example", language: "en", homeUrl: "https://example.test" }],
};
const other = {
  packageName: "en.other", name: "Other", versionCode: "10",
  resources: { apkUrl: "https://upstream.test/o.apk", jarUrl: "https://upstream.test/o.jar" },
  sources: [{ id: "1002", name: "Other", language: "en", homeUrl: "https://other.test" }],
};
const initial = { _comment: "keep me", patches: { "en.other": { versionCode: 11, note: "other patch" } } };

function fixture(t, index = [upstream, other], patches = initial) {
  const cwd = mkdtempSync(join(tmpdir(), "publish-patch-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  writeFileSync(join(cwd, "index.json"), JSON.stringify(index));
  writeFileSync(join(cwd, "patches.json"), JSON.stringify(patches));
  function run(overrides = {}) {
    return stagePatch({ ...args, index: join(cwd, "index.json"), patches: join(cwd, "patches.json"), ...overrides });
  }
  return { cwd, run };
}

test("mirror refresh keeps the Manga Reader label and preserves upstream trust and listings", t => {
  const index = { name: "Keiyoushi", badgeLabel: "KEI", signingKey: "ab".repeat(32),
    contact: { website: "https://example.test" }, extensionList: { extensions: [upstream] } };
  const { cwd } = fixture(t, index, { patches: {} });
  execFileSync(process.execPath, [overlay, "--index", "index.json", "--patches", "patches.json"], { cwd });
  const refreshed = readJson(join(cwd, "index.json"));
  assert.equal(refreshed.name, "Manga Reader");
  assert.equal(refreshed.badgeLabel, "MR");
  assert.equal(refreshed.signingKey, index.signingKey);
  assert.equal(refreshed.contact.website, "https://github.com/c15058512-ui/manga-repo");
  assert.deepEqual(refreshed.extensionList.extensions, [upstream]);
});

test("stage a candidate without touching the original files and apply it through the mirror CLI", t => {
  const index = { extensionList: { extensions: [upstream, other] } };
  const { cwd } = fixture(t, index);
  const flags = Object.entries(args).flatMap(([k, v]) => [`--${k}`, v]);
  execFileSync(process.execPath, [publish, ...flags, "--out", "candidate.json"], { cwd });
  assert.deepEqual(readJson(join(cwd, "patches.json")), initial);
  assert.deepEqual(readJson(join(cwd, "candidate.json")), {
    ...initial, patches: { ...initial.patches, [pkg]: {
      versionCode: 102, versionName: args["version-name"], apkUrl: args["apk-url"], jarUrl: args["jar-url"],
      note: args.note, date: args.date, upstreamSha: args["upstream-sha"],
    } },
  });
  execFileSync(process.execPath, [overlay, "--index", "index.json", "--patches", "candidate.json", "--out", "snapshot.json"], { cwd });
  assert.deepEqual(readJson(join(cwd, "index.json")), index);
  const [patched, existing] = extensions(readJson(join(cwd, "snapshot.json")));
  assert.deepEqual(patched, {
    ...upstream, versionCode: "102", versionName: args["version-name"], patchedByUs: true,
    resources: { ...upstream.resources, apkUrl: args["apk-url"], jarUrl: args["jar-url"] },
  });
  assert.equal(existing.versionCode, "11");
});

test("enforce both version floors and a new release, including when updating in place", t => {
  const { cwd, run } = fixture(t);
  for (const code of ["99", "100", "1.5", "1e3", "9007199254740992"]) {
    assert.throws(() => run({ "version-code": code }), /versionCode/);
  }
  run();
  const previous = readFileSync(join(cwd, "patches.json"), "utf8");
  assert.throws(() => run(), /higher/);
  assert.throws(() => run({ "version-code": "101" }), /higher/);
  assert.throws(() => run({ "version-code": "103" }), /new release tag/);
  assert.equal(readFileSync(join(cwd, "patches.json"), "utf8"), previous);
  run({
    "version-code": "103", "version-name": "1.6.1-fix2",
    "apk-url": `${release}b/example.apk`, "jar-url": `${release}b/example.jar`,
    date: undefined,
  });
  const updated = readJson(join(cwd, "patches.json")).patches[pkg];
  assert.equal(updated.versionCode, 103);
  assert.equal(updated.upstreamSha, args["upstream-sha"]);
  assert.match(updated.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(readdirSync(cwd).sort(), ["index.json", "patches.json"]);
});

test("refuse invalid release URLs or metadata without changing either file", t => {
  const { cwd, run } = fixture(t);
  for (const overrides of [
    { "apk-url": "bad" }, { "jar-url": args["apk-url"] }, { "jar-url": `${release}b/example.jar` },
    { "apk-url": `${release}/example.apk?token=secret` }, { "jar-url": args["jar-url"].replace("https:", "http:") },
    { "apk-url": args["apk-url"].replace("github.com", "github.com.example") },
    { "release-repo": "other/repo" }, { "upstream-sha": undefined },
    { pkg: "en.missing" }, { date: "2026-02-31" }, { "upstream-sha": "bad" }, { out: join(cwd, "index.json") },
  ]) {
    assert.throws(() => run(overrides), /Invalid|Expected|same GitHub release|Cannot overwrite|Usage:/, JSON.stringify(overrides));
  }
  assert.equal(readFileSync(join(cwd, "patches.json"), "utf8"), JSON.stringify(initial));
  assert.deepEqual(readJson(join(cwd, "index.json")), [upstream, other]);
});

test("a failed overlay command leaves the previous file intact and no candidate behind", t => {
  const invalid = { patches: { "en.other": null } };
  const { cwd, run } = fixture(t, [upstream, other], invalid);
  assert.throws(() => run(), /apply-overlay/);
  assert.equal(readFileSync(join(cwd, "patches.json"), "utf8"), JSON.stringify(invalid));
  assert.deepEqual(readdirSync(cwd).sort(), ["index.json", "patches.json"]);
});
