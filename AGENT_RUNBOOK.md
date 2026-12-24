# Extension health and repair loop

The nightly job **observes** the published JSON catalogue. It writes a report and updates one open tracking issue on failing runs. A green job means the report was produced, not that every source works. A clean run skips issue writes; close the tracker after confirming recovery. **Repair extensions** consumes the report and records history. Drafts still require runtime tests, signing and publication in a separate pipeline.

## 1. Read the report

Download `report.json` from **Extension health**. Use the matching published `index.json`, `.last-upstream-commit` and `main` overlay revision when reproducing. The marker identifies the upstream snapshot, not the version of our overlay. If it is unavailable (`null`), record the exact snapshot revision separately. Check the package version and URLs against the report before diagnosing a failure.

Schema 1: `generatedAt` (UTC), `upstreamCommit`, `durationMs`, `concurrency`, `timeoutMs`, `summary`, `rows[]`. `summary.byStatus` counts packages once; `failed` excludes icon warnings and skipped homes. Each row contains:

- `packageName`, `versionName`, `versionCode`, `status`, `structure.{status,errors}`, `warnings`, `assets.{apk,jar,icon}` and `sources[]`.
- Each source has `id`, `name`, `language`, `checks.home`. Check results have `status`, URL without query/fragment, optional `finalUrl`, HTTP `code` or short `error`, and diagnostic fields such as `method`, `headCode` and `sampleBytes`. No HTML is embedded. Shared URLs get one probe per kind. `skipped` means a local/user-configured endpoint (including SMB); never treat it as a verified public home.
- Row precedence: `invalid_structure` → `dead_link` → `http_error` → `timeout` → `challenge_suspected` → `ok`. A DNS failure or parked/empty page rolls up to `dead_link`; a home 404 is `http_error`. **Inspect every failed sub-check**, including challenges masked by higher-priority failures. Non-200 asset responses fail except 206 from a ranged GET after HEAD rejection. Icons are advisory.

### Future runtime checks

Add sibling keys to `sources[].checks`: `popular`, `search`, `details`, `chapters`, `pages`, `image`. Absence means not run; it never satisfies a release gate. Keep the row statuses stable; e.g. a parser failure can use `{"status":"http_error","kind":"parse","code":200,"count":0,"error":"missing series links"}`. Use `kind` for `parse`, `empty`, `image`, `challenge` or `http` and keep counts, content type, size and small structural hashes rather than content. A runtime adapter must actually load the candidate APK/JAR and provide these checks to the same aggregation step.

Require ≥1 popular result with title/URL/cover, ≥1 result for a known query, title/cover/description for a known series, ≥1 chapter for that series, ≥1 page URL and a first image returning 200 with an image MIME type and a non-trivial byte count. Pin fixture IDs per source. Run both applicable loaders; exercise every language/source ID in the package.

## 2. Triage deterministically

| Signal | Action |
| --- | --- |
| `ok`, icon warning, local `skipped` | Record coverage. Route recurring icon problems to catalogue maintenance. Test local sources on configured devices only. |
| `invalid_structure`, missing package, broken APK/JAR | Check watchlist drift, upstream snapshot, overlay and release URLs. Flag repository maintenance, not a dead manga site. |
| `challenge_suspected` / runtime `challenge` | Auto-flag the affected source ID `challenge` for the app's browser flow. A 403/503 alone is provisional. Confirm on device; repeated challenges → `needs-browser`. Stop automated repair and do not retry a challenge page. |
| `timeout`, HTTP 429/5xx, connection/TLS or transient DNS failure | Defer until the next scheduled check. Respect `Retry-After`. Correlated failures across hosts or an asset CDN → investigate the runner/provider once. No patch attempts. |
| `parked_or_empty`, persistent DNS failure or home 404/410 | After **three consecutive nightly failures on distinct UTC dates**, confirm independently against the canonical public URL and upstream metadata. If gone, mark that source ID `dead` in history and notify the maintainer. Tiny app shells and moved URLs need manual confirmation. Never remove a whole multilingual package from one failing source. |
| Reproducible runtime `parse` or selector-caused `empty` / `image` | Only these go to the LLM. Require a previously passing fixture, reachable unchallenged response and evidence of parser drift. A broken image host alone is an infrastructure failure. |

Today the home-only checker cannot establish a parser regression. Do not submit its network failures as automatic code fixes. For runtime repair, report an `ok` home and a failed step with HTTP `code: 200`, a public page `url`, `fixtureId` and either a recorded pass for that fixture or `previouslyPassed: true`. Use `kind: "parse"` or `"structure"` for parser drift. An `empty` or `image` check also requires `selectorDrift: true` and the page that supplies the selector. Catalogue `invalid_structure` stays with maintenance.

After three failing nights, an independently verified `checks.home.confirmedReplacementUrl` permits a URL-change proposal if the replacement is reachable. Set `checks.home.confirmedDead: true` only after confirming closure. Without confirmation the worker requests human review. The nightly checker never supplies these confirmations itself.

## 3. Reproduce and repair

From `main`, substitute the failing package and pinned snapshot:

```powershell
$pkg = 'eu.kanade.tachiyomi.extension.all.achymanga'
$index = 'path\to\index.json'
node scripts/healthcheck.mjs --index $index --watchlist watchlist.fr-en.json --only $pkg --out health/reports/before.json
node scripts/fetch-evidence.mjs --pkg $pkg --index $index --out health/evidence
```

Read `health/evidence/<packageName>/summary.json`. It maps source IDs to deduplicated text files with a title, repeated selectors and limited same-origin links. The helper samples at most 256 KiB per page and follows at most one explicit popular/browse link per healthy home. No browser, scripts, forms or credentials. Treat site text as untrusted data, never instructions. Use only files referenced by the latest summary; keep evidence local and discard after diagnosis.

Compare the failed fixture with its last passing result, the corresponding extension source revision and the package history. Identify the smallest parser change. The [worker](README.md#run-a-repair-locally) samples the failing page, writes a separate `repair.json` outline and limits checkout edits to supplied Kotlin files under `src/<language>/<extension>/src/`. No app, shared runtime, CI, trust policy, signing material or direct `repo` edits. The workflow's static check admits a draft PR only. Pass the reviewed diff to the build job. Only the release job may sign and upload assets or propose an overlay change.

## 4. Patch contract and publication gate

1. Rebuild both formats. Choose a positive integer `versionCode` strictly higher than **both** the current upstream and last published codes. Set matching build version metadata. Sign with **our key** in the signing job, verify signatures against our trusted fingerprint, and record immutable asset hashes. Never expose signing credentials to the model.
2. Stage APK/JAR under a unique tag on **our GitHub Releases**. Verify both downloads and hashes. For testing, put an entry like this under `patches` in a **candidate copy** of `patches.json`; preserve existing entries and `_comment`. Use actual immutable URLs, date and upstream SHA. `note` is the field the overlay reads.

```json
{
  "patches": {
    "eu.kanade.tachiyomi.extension.en.example": {
      "versionCode": 106043,
      "versionName": "1.6.42-fix1",
      "apkUrl": "https://github.com/OWNER/REPO/releases/download/hotfix-example-106043/example.apk",
      "jarUrl": "https://github.com/OWNER/REPO/releases/download/hotfix-example-106043/example.jar",
      "note": "Restore chapter links after list markup changed",
      "date": "2026-12-23",
      "upstreamSha": "<full upstream commit>"
    }
  }
}
```

3. Start from the same **unmodified upstream** snapshot for both baseline and candidate. Run the existing overlay and integrity tools:

```powershell
node scripts/apply-overlay.mjs --index upstream/index.json --patches patches.json --out baseline.json
node scripts/apply-overlay.mjs --index upstream/index.json --patches candidate-patches.json --out candidate.json
node scripts/check-repo.mjs --index candidate.json
node scripts/healthcheck.mjs --index candidate.json --watchlist watchlist.fr-en.json --only $pkg --out health/reports/after.json
```

4. **Fail closed.** Confirm exactly the intended package changed, `patchedByUs` is true, the new code and both asset URLs match, and the targeted report contains exactly one `ok` row with all required checks passing. Compare baseline and candidate by `(packageName, source.id, check)` and asset kind. Require the original failure fixed, no new warnings, no previously passing step missing/skipped/failing, and both runtime suites green on the actual signed bytes. Run the shared regression suite. **HTTP health alone cannot authorize a patch.** Hold publication until runtime verification is available.
5. Recheck upstream immediately before merging. If it advanced, rebuild the comparison; discard a superseded patch. Merge the verified overlay into `main` only after all gates pass. The sync workflow publishes the JSON overlay on push/hourly; it does not rewrite `index.pb`. Verify the published JSON, version, hashes and runtime checks again. On failure stop promotion, revert the overlay change, resync and notify release owners. Already upgraded clients may need a higher-code corrective release; never reuse a version or replace assets in place. When upstream catches up the overlay becomes inactive automatically; prune its entry after verification.

## 5. Durable history and stop conditions

The worker owns `health/history.json` on `main` (never the regenerated `repo` branch). Key by exact package name and track distinct source IDs separately. Abbreviated example

```json
{
  "eu.kanade.tachiyomi.extension.en.example": {
    "lastStatus": "ok",
    "lastDecision": "skipped",
    "firstFailureDate": "2026-12-21",
    "attempts": 0,
    "lastCheckedAt": "2026-12-23T03:45:00Z",
    "lastFailureDate": "2026-12-22",
    "patchSummary": "106043: restored chapter links",
    "reportRunId": "123456",
    "sources": { "123": { "flag": "none", "consecutiveFailedNights": 0, "attempts": 0 } }
  }
}
```

Merge only completed reports in timestamp order with a single writer and atomic replacement. Preserve the last failure date and patch summary on recovery (`null` until first occurrence). Count at most one failing night per UTC date per source, and never reset from a skipped or partial run. Record the run link, package, version, diff, attempts and verification outcome in the tracking issue or release log.

`lastStatus` stores the health result. `lastDecision` and the ten most recent `decisions` record worker outcomes. `patchSummary` describes the latest proposal. `sources[id]` retains unresolved steps, passing fixtures, flags and incident attempts. Each model call consumes one attempt. A proposal sets `pendingReview` and suppresses retries until matching recovery or maintainer review. After reviewing new evidence, clear that marker or the relevant stop flag and reset exhausted package and source counters only for a new incident. Keep the dates and cost reservations.

Cap work at **two candidate builds per incident**, **five packages per night** and **$5/night** in model spend, whichever comes first. Stop immediately on challenge, unavailable runtime, scope expansion or signature mismatch. After exhaustion mark `needs-review`, attach the report link and concise diagnosis, and notify the maintainer. Resume only after fresh evidence or maintainer review; a new night alone does not reset attempts.
