#!/usr/bin/env node
// Stage metadata for an already uploaded release. Signing, hash checks and
// runtime verification remain release gates (AGENT_RUNBOOK.md, section 4).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { extensions, parseUrl, readJson } from "./health-lib.mjs";

const DEFAULT_RELEASE_REPO = "c15058512-ui/manga-repo";

function versionCode(value) {
  const code = Number(value);
  if (!["number", "string"].includes(typeof value) || !/^\d+$/.test(value) || !Number.isSafeInteger(code) || code <= 0) {
    throw new Error("Expected a positive integer versionCode");
  }
  return code;
}

function release(value, kind, releaseRepo) {
  const url = parseUrl(value);
  const match = url?.pathname.match(/^\/([\w-]+\/[\w.-]+)\/releases\/download\/[\w.+-]+\/([\w.+-]+)\.(apk|jar)$/);
  if (!match || match[3] !== kind || value !== `https://github.com${url.pathname}`) {
    throw new Error(`Invalid ${kind} URL. Use https://github.com/${releaseRepo}/releases/download/TAG/FILE.${kind}`);
  }
  if (match[1].toLowerCase() !== releaseRepo.toLowerCase()) {
    throw new Error(`Invalid ${kind} URL. Expected release repo ${releaseRepo}`);
  }
  return value.slice(0, value.lastIndexOf("/") + 1);
}

export function stagePatch(args) {
  const { index, pkg, patches = "patches.json", out = patches, date = new Date().toISOString().slice(0, 10) } = args;
  const releaseRepo = (args["release-repo"] ?? process.env.RELEASE_REPO ?? DEFAULT_RELEASE_REPO).trim();
  if (!/^[\w-]+\/[\w.-]+$/.test(releaseRepo)) {
    throw new Error("Invalid release repository");
  }
  const versionName = args["version-name"]?.trim(), note = args.note?.trim();
  const apkUrl = args["apk-url"], jarUrl = args["jar-url"], upstreamSha = args["upstream-sha"];
  if (!index || !pkg || !/^\w+(?:\.\w+)+$/.test(pkg) || !versionName || !note || !args["version-code"] || !apkUrl || !jarUrl || !upstreamSha) {
    throw new Error("Usage: publish-patch.mjs --index <upstream.json> --pkg <packageName> --version-code <N> --version-name <name> --apk-url <url> --jar-url <url> --note <text> --upstream-sha <sha> [--date YYYY-MM-DD] [--release-repo owner/repo] [--patches patches.json] [--out <candidate.json>]");
  }
  if (existsSync(out) && realpathSync(out) === realpathSync(index)) throw new Error("Cannot overwrite the upstream index");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new Error("Invalid date, expected YYYY-MM-DD");
  }
  if (!/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(upstreamSha)) throw new Error("Invalid upstream SHA");
  const tag = release(apkUrl, "apk", releaseRepo);
  if (tag !== release(jarUrl, "jar", releaseRepo)) throw new Error("APK and JAR must be from the same GitHub release");

  const entries = extensions(readJson(index)).filter(e => e?.packageName === pkg);
  if (entries.length !== 1 || entries[0].patchedByUs) throw new Error("Expected exactly one unpatched upstream package");
  const doc = readJson(patches);
  if (!doc?.patches || typeof doc.patches !== "object" || Array.isArray(doc.patches)) throw new Error("Expected a patches object");
  const previous = doc.patches[pkg];
  const code = versionCode(args["version-code"]);
  if (code <= versionCode(entries[0].versionCode) || (previous !== undefined && code <= versionCode(previous?.versionCode))) {
    throw new Error("versionCode must be higher than both upstream and the previous patch");
  }
  if (previous?.apkUrl?.startsWith(tag) || previous?.jarUrl?.startsWith(tag)) throw new Error("Use a new release tag for each build");
  doc.patches[pkg] = { versionCode: code, versionName, apkUrl, jarUrl, note, date, upstreamSha };

  // Use exactly the same CLIs as sync-snapshot.yml. Only replace the target
  // after verifying what a client will see in the generated index.
  mkdirSync(dirname(out), { recursive: true });
  const candidate = resolve(`${out}.${randomUUID()}.tmp`);
  const snapshot = `${candidate}.index`;
  try {
    writeFileSync(candidate, JSON.stringify(doc, null, 2) + "\n", { flag: "wx" });
    execFileSync(process.execPath, [fileURLToPath(new URL("./apply-overlay.mjs", import.meta.url)),
      "--index", resolve(index), "--patches", candidate, "--out", snapshot], { stdio: ["ignore", "ignore", "pipe"] });
    const applied = extensions(readJson(snapshot)).find(e => e.packageName === pkg);
    if (applied?.patchedByUs !== true || applied.versionCode !== String(code) || applied.versionName !== versionName ||
        applied.resources?.apkUrl !== apkUrl || applied.resources?.jarUrl !== jarUrl || applied.patchNote !== undefined) {
      throw new Error("Candidate failed overlay verification");
    }
    execFileSync(process.execPath, [fileURLToPath(new URL("./check-repo.mjs", import.meta.url)),
      "--index", snapshot, "--min-extensions", "1", "--reject-extension-list-url"], { stdio: ["ignore", "ignore", "pipe"] });
    renameSync(candidate, out);
    return `Verified ${pkg} ${code} in ${out}`;
  } finally {
    rmSync(snapshot, { force: true });
    rmSync(candidate, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const flags = ["index", "patches", "out", "pkg", "version-code", "version-name", "apk-url", "jar-url", "note", "date", "upstream-sha", "release-repo"];
    const { values } = parseArgs({ options: Object.fromEntries(flags.map(k => [k, { type: "string" }])) });
    console.log(stagePatch(values));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
