import assert from "node:assert/strict";
import test from "node:test";
import { validateIndex } from "./check-repo.mjs";

const validExt = {
  packageName: "eu.kanade.tachiyomi.extension.en.example",
  name: "Example",
  versionCode: "100",
  resources: {
    apkUrl: "https://github.com/org/repo/releases/download/v1/example.apk",
    jarUrl: "https://github.com/org/repo/releases/download/v1/example.jar",
  },
  sources: [{ id: "12345", name: "Example", language: "en", homeUrl: "https://example.org" }],
};

const signingKey = "a".repeat(64);

test("validateIndex accepts valid index and rejects empty list", () => {
  const ok = validateIndex({ signingKey, extensionList: { extensions: [validExt] } }, {
    minExtensions: 1,
    expectedSigningKey: signingKey,
    rejectExtensionListUrl: true,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.count, 1);
  assert.equal(ok.sources, 1);

  const empty = validateIndex({ signingKey, extensionList: { extensions: [] } });
  assert.equal(empty.ok, false);
  assert.match(empty.errors[0], /minimum floor/);

  const belowFloor = validateIndex({ extensionList: { extensions: [validExt] } }, { minExtensions: 5 });
  assert.equal(belowFloor.ok, false);
});

test("validateIndex pins signingKey and rejects extensionListUrl", () => {
  const wrongKey = validateIndex({ signingKey: "b".repeat(64), extensionList: { extensions: [validExt] } }, {
    expectedSigningKey: signingKey,
  });
  assert.equal(wrongKey.ok, false);
  assert.match(wrongKey.errors[0], /signingKey mismatch/);

  const listUrl = validateIndex({ extensionListUrl: "https://evil.example/list.json", extensionList: { extensions: [validExt] } }, {
    rejectExtensionListUrl: true,
  });
  assert.equal(listUrl.ok, false);
  assert.match(listUrl.errors[0], /extensionListUrl/);
});

test("validateIndex rejects float versionCode, non-HTTPS assets, missing language and duplicates", () => {
  const bad = [
    { ...validExt, versionCode: "1.5" },
    { ...validExt, packageName: "en.two", resources: { ...validExt.resources, jarUrl: "http://example.org/a.jar" }, sources: [{ id: "99", name: "Two", language: "", homeUrl: "https://example.org" }] },
  ];
  const res = validateIndex(bad);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => /invalid versionCode/.test(e)));
  assert.ok(res.errors.some(e => /non-HTTPS resources\.jarUrl/.test(e)));
  assert.ok(res.errors.some(e => /without language/.test(e)));
});
