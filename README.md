# MangaReader repo

Our own extension repository, served in the same format as Keiyoushi so the app can consume it directly.

## Layout

- `main` branch = tools + our patches:
  - `.github/workflows/sync-snapshot.yml` — hourly snapshot of Keiyoushi + overlay apply → pushes to the `repo` branch.
  - `scripts/apply-overlay.mjs` — applies `patches.json` on top of upstream `index.json` (only when our `versionCode` is higher).
  - `scripts/check-repo.mjs` — validates `index.json` structure and (optionally) checks download links.
  - `.github/workflows/healthcheck.yml` — nightly published-index check, JSON artifact, run summary and tracking issue.
  - `scripts/healthcheck.mjs`, `scripts/fetch-evidence.mjs` — report and targeted evidence tools; see [AGENT_RUNBOOK.md](AGENT_RUNBOOK.md) for triage and release gates.
  - `patches.json` — our hot-fix overlay, keyed by extension `packageName`.
  - `watchlist.fr-en.json` — all FR/EN/all-language extensions from the current snapshot (the agent's starting watch set).
- `repo` branch = generated snapshot served to the app (created by the workflow, never edited by hand):
  `index.json`, `index.pb`, `index.html`, `release-assets.json`, `.last-upstream-commit`.

## App-facing URL (once pushed to GitHub)

```
https://raw.githubusercontent.com/<owner>/<repo>/repo/index.json
```

## Local usage

```powershell
# validate a snapshot
node scripts/check-repo.mjs --index path\to\index.json

# check download links for the FR/EN watchlist (network)
node scripts/check-repo.mjs --index path\to\index.json --http --watchlist watchlist.fr-en.json --limit 20

# preview overlay application
node scripts/apply-overlay.mjs --index path\to\index.json --patches patches.json --out path\to\index.patched.json

# Node 20+, no install. Run the offline tests from the repo root.
node --test

# Network sample; remove --limit for the complete watchlist.
node scripts/healthcheck.mjs --index path\to\index.json --watchlist watchlist.fr-en.json --limit 5 --out health/reports/sample.json

# Published snapshot, one watched package. Defaults: 8 simultaneous requests, 15000 ms per probe.
$pkg = 'eu.kanade.tachiyomi.extension.all.achymanga'
node scripts/healthcheck.mjs --index-url 'https://raw.githubusercontent.com/<owner>/<repo>/repo/index.json' --watchlist watchlist.fr-en.json --only $pkg --concurrency 4 --timeout-ms 10000 --out health/reports/single.json

# Collect text outlines + summary.json in health/evidence/<packageName>/ from a matching local snapshot.
node scripts/fetch-evidence.mjs --pkg $pkg --index path\to\index.json --out health/evidence
```

**Extension health** runs at 03:41 UTC or manually after the first snapshot. It reads the public `repo` branch by default; set the Actions repository variable `HEALTH_INDEX_URL` to override the URL. Enable Issues for the tracking issue. The workflow uses `contents: read` and `issues: write`, keeps the JSON artifact for 30 days and skips issue writes on a clean run. Source failures are report data: check `summary.failed`, not the process exit code. Invalid inputs or a failed index download stop the job.

The checker probes release assets, icons and public home pages. Local-only endpoints are skipped. It does not execute extensions; reader-level tests and automatic repairs require the future runtime and build pipeline.

## One-time setup when the GitHub account is ready

1. Create an empty repo on GitHub (e.g. `manga-repo`, public).
2. From this folder:
   ```powershell
   git remote add origin https://github.com/<owner>/manga-repo.git
   git push -u origin main
   ```
3. In the repo: Settings → Actions → General → Workflow permissions → "Read and write permissions".
4. Run the "Sync Upstream + Apply Patches" workflow once (Actions tab → Run workflow) or wait for the schedule.
   It creates the `repo` branch.
5. Optional: protect the `repo` branch from manual edits (it gets force-pushed hourly).

## Patching an extension (what the agent will do)

1. Fix the extension source, rebuild it, sign it with our key, upload `.apk`/`.jar` to our GitHub Releases.
2. Add to `patches.json`:
   ```json
   {
     "eu.kanade.tachiyomi.extension.en.example": {
       "versionCode": 100001,
       "versionName": "1.6.1-fix1",
       "apkUrl": "https://github.com/<owner>/manga-repo/releases/download/hotfix-<date>/tachiyomi-en.example-v1.6.1-fix1.apk",
       "jarUrl": "https://github.com/<owner>/manga-repo/releases/download/hotfix-<date>/tachiyomi-en.example-v1.6.1-fix1.jar",
       "note": "fixed chapter list selector"
     }
   }
   ```
3. Commit/push `main` → workflow rebuilds `repo` branch → apps see the higher version and update.
4. When upstream ships a fix with an equal/higher `versionCode`, our patch drops out automatically.
