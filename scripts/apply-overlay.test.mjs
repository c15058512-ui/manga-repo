import assert from "node:assert/strict";
import test from "node:test";
import { applyOverlay } from "./apply-overlay.mjs";

const upstream = {
  packageName: "eu.kanade.tachiyomi.extension.en.example",
  versionCode: "100",
  versionName: "1.0.0",
  resources: { apkUrl: "https://upstream/a.apk", jarUrl: "https://upstream/a.jar", iconUrl: "https://upstream/i.png" },
};

test("applyOverlay logs previous -> new versionCode, omits patchNote by default, rewrites contact metadata", () => {
  const index = {
    name: "Keiyoushi",
    badgeLabel: "KEI",
    signingKey: "a".repeat(64),
    contact: { website: "https://keiyoushi.github.io", discord: "https://discord.gg/old" },
    iconUrl: "https://keiyoushi.github.io/icon.png",
    extensionList: { extensions: [structuredClone(upstream)] },
  };
  const res = applyOverlay(index, {
    patches: {
      [upstream.packageName]: {
        versionCode: 105,
        versionName: "1.0.5-fix1",
        apkUrl: "https://github.com/c15058512-ui/manga-repo/releases/download/t1/a.apk",
        jarUrl: "https://github.com/c15058512-ui/manga-repo/releases/download/t1/a.jar",
        note: "internal note",
      },
    },
  });
  assert.deepEqual(res.applied, [`${upstream.packageName} 100 -> 105`]);
  assert.equal(res.index.name, "Manga Reader");
  assert.equal(res.index.badgeLabel, "MR");
  assert.equal(res.index.contact.website, "https://github.com/c15058512-ui/manga-repo");
  assert.equal(res.index.iconUrl, undefined);
  assert.equal(res.index.extensionList.extensions[0].patchedByUs, true);
  assert.equal(res.index.extensionList.extensions[0].patchNote, undefined);
});

test("applyOverlay handles superseded, unmatched, comment keys and rejects partial or bad entries", () => {
  const res = applyOverlay([structuredClone(upstream)], {
    _comment: "ignored",
    [upstream.packageName]: { versionCode: 100 },
    "en.missing": { versionCode: 101 },
  });
  assert.equal(res.applied.length, 0);
  assert.equal(res.superseded.length, 1);
  assert.equal(res.unmatched.length, 1);

  assert.throws(() => applyOverlay([structuredClone(upstream)], {
    patches: { [upstream.packageName]: { versionCode: 101, apkUrl: "https://example.org/a.apk" } },
  }), /both apkUrl and jarUrl/);
  assert.throws(() => applyOverlay([structuredClone(upstream)], {
    patches: { [upstream.packageName]: null },
  }), /expected object/);
  assert.throws(() => applyOverlay([structuredClone(upstream)], {
    patches: { [upstream.packageName]: { versionCode: "1.5" } },
  }), /versionCode/);
});
