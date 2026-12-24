# MangaReader repo

Our own extension repository, served in the same format as Keiyoushi so the app can consume it directly.

## Layout

- `main` branch = tools + our patches:
  - `.github/workflows/sync-snapshot.yml` — hourly snapshot of Keiyoushi + overlay apply → pushes to the `repo` branch.
  - `scripts/apply-overlay.mjs` — sets the Manga Reader name and MR badge, preserves the upstream signer and applies `patches.json` on top of upstream `index.json` (only when our `versionCode` is higher).
  - `scripts/check-repo.mjs` — validates `index.json` structure and (optionally) checks download links.
  - `.github/workflows/healthcheck.yml` — nightly published-index check, JSON artifact, run summary and tracking issue.
  - `scripts/healthcheck.mjs`, `scripts/fetch-evidence.mjs` — report and targeted evidence tools; see [AGENT_RUNBOOK.md](AGENT_RUNBOOK.md) for triage and release gates.
  - `.github/workflows/repair.yml` and `scripts/repair-worker.mjs` triage the report, record history and prepare draft PRs in the source fork.
  - `scripts/publish-patch.mjs` checks release metadata against the existing overlay before writing it.
  - `patches.json` — our hot-fix overlay, keyed by extension `packageName`.
  - `watchlist.fr-en.json` — all FR/EN/all-language extensions from the current snapshot (the agent's starting watch set).
- `repo` branch = generated snapshot served to the app (created by the workflow, never edited by hand):
  `index.json`, `index.pb`, `index.html`, `release-assets.json`, `.last-upstream-commit`.

## Live Android catalogue

```
https://raw.githubusercontent.com/c15058512-ui/manga-repo/repo/index.json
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
node scripts/healthcheck.mjs --index-url 'https://raw.githubusercontent.com/c15058512-ui/manga-repo/repo/index.json' --watchlist watchlist.fr-en.json --only $pkg --concurrency 4 --timeout-ms 10000 --out health/reports/single.json

# Collect text outlines + summary.json in health/evidence/<packageName>/ from a matching local snapshot.
node scripts/fetch-evidence.mjs --pkg $pkg --index path\to\index.json --out health/evidence
```

**Extension health** runs at 03:41 UTC or manually after the first snapshot. It reads the public `repo` branch by default; set the Actions repository variable `HEALTH_INDEX_URL` to override the URL. Enable Issues for the tracking issue. The workflow uses `contents: read` and `issues: write`, keeps the JSON artifact for 30 days and skips issue writes on a clean run. Source failures are report data: check `summary.failed`, not the process exit code. Invalid inputs or a failed index download stop the job.

The checker probes release assets, icons and public home pages. Local-only endpoints are skipped. Current nightly reports support monitoring and escalation. Automatic parser proposals require reader-level checks from a runtime adapter. A confirmed home URL move also qualifies under the [triage rules](AGENT_RUNBOOK.md#2-triage-deterministically).

## Run a repair locally

Run these commands from the tools repository on Node 20+. The offline fixture exercises a parser failure, a challenge, a 404, a missing package and a healthy source. Its sample history and report are ignored by Git.

```powershell
node --test scripts/*.test.mjs
$check = 'node "' + (Resolve-Path scripts/check-repair.mjs).Path + '"'
node scripts/repair-worker.mjs --mock --report scripts/fixtures/repair-report.json `
  --source-dir scripts/fixtures/extensions-source --validate-cmd $check --max 1 `
  --history health/reports/demo-history.json --evidence-dir health/evidence/mock `
  --out health/reports/mock-repair.json

# Read-only triage of a downloaded nightly report, with no network or model calls
node scripts/repair-worker.mjs --report health/reports/report.json --dry-run --out health/reports/preview.json

# Live evidence and model calls, with the three LLM environment variables set
node scripts/repair-worker.mjs --report health/reports/report.json --source-dir ..\extensions-source `
  --validate-cmd $check --max 2 --history health/history.json `
  --evidence-dir health/evidence --out health/reports/repair-report.json
```

The worker skips duplicate and older reports. Use a fresh demo history path to repeat the example, or combine `--mock --dry-run` for a simulation that only writes the report. Without `--source-dir`, proposals remain in the report with validation `not_run`. With a checkout, edits apply only to a temporary copy. An optional trusted `--validate-cmd` runs there for up to 120 seconds with a restricted environment and `REPAIR_FILES` containing a JSON array of changed paths. The included validator checks package declarations, encoding and conflict markers. It does not compile Kotlin.

Inspect `summary.byStatus` and each row's `reason`, `target`, `evidence`, `proposal` and `validation`. Individual failures are report data. Invalid inputs stop the command. The worker saves a bounded outline in `<evidence-dir>/<packageName>/repair.json`. Keep that directory local. Only the workflow's separate PR step writes to GitHub.

## Configure Repair extensions

The workflow follows a successful **Extension health** run on `main` in this repository. A manual dispatch on `main` selects the most recent successful health run. Configure the following under Settings → Secrets and variables → Actions before enabling repairs.

| Setting | Type | Value |
| --- | --- | --- |
| `EXTENSIONS_SOURCE_REPO` | Variable | Your Kotlin fork as `owner/extensions-source`. Replace the disabled `OWNER/extensions-source` placeholder. |
| `EXTENSIONS_SOURCE_TOKEN` | Secret | Fine-grained token restricted to that fork with read/write Contents and Pull requests. Used for checkout and draft PRs. |
| `LLM_BASE_URL` | Variable | HTTPS API base including any version prefix, e.g. `https://provider.example/v1`. The client appends `/chat/completions`. Local tests can use loopback HTTP. |
| `LLM_MODEL` | Variable | Chat model supporting JSON object responses and `max_tokens`. |
| `LLM_API_KEY` | Secret | Provider bearer token. Only the worker step receives it. |
| `LLM_REQUEST_MAX_CENTS` | Optional variable | Conservative upper bound in US cents for one request, default 100. Set it for the provider's rates and enforce the $5 daily cap at the provider too. |

The built-in `GITHUB_TOKEN` needs Actions read and Contents write in this repository. Allow the workflow to commit `health/history.json` to `main`. Runs are serialized. The workflow retains `extension-repair-<run>-<attempt>` for 30 days, summarizes escalations and uses `gh` to create or update one draft PR per validated proposal. It checks out the source fork's default branch without persisted credentials. It runs only the static validator on candidate files. Review the diff and run isolated build and runtime checks before merging. No signing secrets belong in this workflow.

## Setup for a new deployment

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

## Stage a signed release in the overlay

After review, rebuild both formats, sign them and upload the verified files to a unique GitHub release. The build, signing and upload pipeline is still separate work. Stage a candidate against an unmodified upstream snapshot.

```powershell
$release = 'https://github.com/OWNER/REPO/releases/download/hotfix-example-106043'
node scripts/publish-patch.mjs --index upstream/index.json --patches patches.json `
  --pkg eu.kanade.tachiyomi.extension.en.example --version-code 106043 --version-name 1.6.42-fix1 `
  --apk-url "$release/example.apk" --jar-url "$release/example.jar" --note "Restore chapter links" `
  --upstream-sha (Get-Content upstream/.last-upstream-commit) --out health/reports/candidate-patches.json
```

Both URLs must point to the same HTTPS GitHub release. The code must exceed both upstream and the existing patch. The helper uses today's UTC date unless given `--date YYYY-MM-DD`, validates through `apply-overlay.mjs` and atomically writes the candidate. Omitting `--out` updates `--patches` in place (default `patches.json`). It does not fetch assets, verify signatures or publish. Complete [all release gates](AGENT_RUNBOOK.md#4-patch-contract-and-publication-gate) before merging the candidate into `main`. The next sync applies it until upstream catches up.
