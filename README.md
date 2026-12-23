# MangaReader repo

Our own extension repository, served in the same format as Keiyoushi so the app can consume it directly.

## Layout

- `main` branch = tools + our patches:
  - `.github/workflows/sync-snapshot.yml` — hourly snapshot of Keiyoushi + overlay apply → pushes to the `repo` branch.
  - `scripts/apply-overlay.mjs` — applies `patches.json` on top of upstream `index.json` (only when our `versionCode` is higher).
  - `scripts/check-repo.mjs` — validates `index.json` structure and (optionally) checks download links.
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
```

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
