#!/usr/bin/env node
// History is a map keyed by packageName, then sources by source ID. Counters
// survive skipped/partial checks. See AGENT_RUNBOOK.md §5 for the retry rules.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readJson } from "./health-lib.mjs";
import { parseProposal, readSources, readThemeContext, validateProposal } from "./repair-edits.mjs";
import { collectEvidence, completionWithUsage, endpoint } from "./repair-provider.mjs";
import { ATTEMPT_LIMIT, flagChallenge, NIGHTLY_LIMIT, triage } from "./repair-triage.mjs";

function writeJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validKey = key => typeof key === "string" && /^[\w-]{1,160}$/.test(key) && !Object.hasOwn(Object.prototype, key);
const count = n => Number.isSafeInteger(n) && n >= 0;
const validDate = date => typeof date === "string" && Number.isFinite(Date.parse(date));

function validateInputs(report, history) {
  if (report?.schemaVersion !== 1 || !validDate(report.generatedAt) || !Array.isArray(report.rows) ||
      report.completed === false || (report.summary && report.summary.total !== report.rows.length)) {
    throw new Error("Expected a complete schema 1 health report");
  }
  const packages = new Set();
  for (const row of report.rows) {
    if (!object(row) || typeof row.packageName !== "string" || !row.packageName.split(".").every(validKey) ||
        packages.has(row.packageName) || typeof row.status !== "string" || !Array.isArray(row.sources)) {
      throw new Error("Invalid or duplicate health report row");
    }
    packages.add(row.packageName);
    for (const source of row.sources) {
      if (!object(source) || (source.id != null && !validKey(String(source.id))) || !object(source.checks) ||
          Object.values(source.checks).some(c => !object(c) || typeof c.status !== "string")) {
        throw new Error("Invalid health report source");
      }
    }
  }
  if (!object(history)) throw new Error("Invalid history");
  for (const entry of Object.values(history)) {
    if (!object(entry) || (entry.lastCheckedAt != null && !validDate(entry.lastCheckedAt)) ||
        !count(entry.attempts ?? 0) || !object(entry.sources ?? {}) ||
        !Array.isArray(entry.decisions ?? []) || !count(entry.reservedCents ?? 0) ||
        Object.values(entry.sources ?? {}).some(s => !object(s) || !count(s.attempts) || !count(s.consecutiveFailedNights))) {
      throw new Error("Invalid package history");
    }
  }
}

function revision(dir) {
  if (!dir || !existsSync(join(dir, ".git"))) return null;
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

function options(argv) {
  const strings = ["report", "history", "out", "max", "evidence-dir", "source-dir", "validate-cmd"];
  const { values: args } = parseArgs({ args: argv, options: {
    ...Object.fromEntries(strings.map(key => [key, { type: "string" }])),
    mock: { type: "boolean" }, "dry-run": { type: "boolean" },
  } });
  if (!args.report) throw new Error("Usage: repair-worker.mjs --report <report.json> [--mock] [--dry-run] [--max N] [--source-dir <checkout>] [--validate-cmd <command>] [--evidence-dir <dir>] [--history <file>] [--out <file>]");
  args.history ??= "health/history.json";
  args.out ??= "health/reports/repair-report.json";
  args.max = Number(args.max ?? NIGHTLY_LIMIT);
  if (!count(args.max) || !args.max) throw new Error("Invalid --max");
  if (args["validate-cmd"] && !args["source-dir"]) throw new Error("--validate-cmd requires --source-dir");
  if (new Set([args.report, args.history, args.out].map(path => resolve(path))).size !== 3) {
    throw new Error("Report, history and output must be separate files");
  }
  return args;
}

export async function runWorker(argv) {
  const args = options(argv);
  const mock = !!args.mock, dryRun = !!args["dry-run"];
  const sourceDir = args["source-dir"], evidenceDir = args["evidence-dir"] ?? "health/evidence";
  const report = readJson(args.report);
  const history = existsSync(args.history) ? readJson(args.history) : {};
  validateInputs(report, history);
  const at = new Date(report.generatedAt).toISOString();
  const date = at.slice(0, 10);
  const today = mock ? date : new Date().toISOString().slice(0, 10);
  const rawReserve = (process.env.LLM_REQUEST_MAX_CENTS ?? "").trim() || "100";
  const reserve = mock ? 0 : Number(rawReserve);
  if (!mock && (!count(reserve) || !reserve)) throw new Error("Invalid LLM_REQUEST_MAX_CENTS");
  if (!mock && reserve > 500) throw new Error("LLM_REQUEST_MAX_CENTS cannot exceed nightly budget (500)");
  const prior = Object.values(history);
  let remaining = NIGHTLY_LIMIT - prior.filter(e => e.lastAttemptDate === date || e.chargedOn === today).length;
  let budget = 500 - prior.reduce((n, e) => n + (e.chargedOn === today ? e.reservedCents ?? 0 : 0), 0);
  let considered = 0, attempts = 0;
  const rows = [];
  const sourceRevision = revision(sourceDir);

  async function repair(row, entry, result, candidate) {
    const { packageName } = row;
    const state = entry.sources[candidate.sourceId];
    result.target = candidate;
    if (dryRun && !mock) return ["skipped", "Dry run, eligible for evidence collection"];
    if (considered >= Math.min(args.max, NIGHTLY_LIMIT) || remaining <= 0 ||
        budget < reserve || entry.chargedOn === today) return ["skipped", "Run or nightly budget reached"];
    const url = mock ? null : endpoint(process.env);
    let files = [];
    let themeContext = [];
    if (sourceDir) {
      try {
        files = readSources(sourceDir, packageName);
        themeContext = readThemeContext(sourceDir, files);
      } catch (error) {
        if (error?.code === "ENOENT") {
          state.flag = "needs-review";
          return ["needs_human", "Extension source directory not found"];
        }
        throw error;
      }
    }
    const evidence = await collectEvidence(candidate, mock);
    result.evidence = evidence;
    if (!dryRun) writeJson(join(evidenceDir, packageName, "repair.json"), { at, candidate, evidence });
    if (evidence.status === "challenge_suspected") {
      flagChallenge(state, date);
      return ["flagged_challenge", "Challenge while collecting evidence"];
    }
    if (evidence.status !== "ok") return ["skipped", "Evidence unavailable or unreachable"];
    // Only count actionable evidence-backed candidates toward the nightly cap.
    considered++;
    entry.lastAttemptDate = date;
    entry.chargedOn = today;
    entry.reservedCents = reserve;
    entry.attempts++;
    state.attempts++;
    remaining--;
    budget -= reserve;
    attempts++;
    try {
      const { value, usage } = await completionWithUsage(
        url, packageName, candidate, evidence, files, entry.patchSummary, themeContext,
      );
      if (usage) result.usage = usage;
      if (object(value) && Object.keys(value).length === 2 && typeof value.summary === "string" &&
          Array.isArray(value.edits) && value.edits.length === 0) {
        state.flag = "needs-review";
        return ["needs_human", "Model found no supported repair"];
      }
      result.proposal = parseProposal(value, packageName, files);
      if (sourceDir) {
        result.validation = validateProposal(sourceDir, result.proposal, files, args["validate-cmd"]);
        if (result.validation.status === "failed") throw new Error("Validation command failed");
      }
      entry.patchSummary = result.proposal.summary;
      state.pendingReview = true;
      return ["proposed", "Await source review and release gates"];
    } catch (error) {
      if (entry.attempts >= ATTEMPT_LIMIT || state.attempts >= ATTEMPT_LIMIT ||
          /out-of-scope|not supplied/i.test(error.message)) {
        state.flag = "needs-review";
        return ["needs_human", error.message];
      }
      return ["failed", error.message];
    }
  }

  for (const row of report.rows) {
    const { packageName } = row;
    const entry = history[packageName] ??= {};
    const previous = entry.lastCheckedAt;
    const decision = triage(row, entry, at);
    const result = { packageName, healthStatus: row.status, versionCode: row.versionCode ?? null,
      evidence: null, proposal: null, validation: { status: "not_run" } };
    let { status, reason } = decision;
    if (decision.candidate) {
      try {
        [status, reason] = await repair(row, entry, result, decision.candidate);
      } catch (error) {
        status = "failed";
        reason = error.message;
      }
    }
    rows.push({ ...result, status, reason, attempts: entry.attempts });
    if (entry.lastCheckedAt === previous) continue;
    entry.reportRunId = process.env.GITHUB_RUN_ID ?? null;
    entry.lastDecision = status;
    const record = { at, status, reason, attempts: entry.attempts, validation: result.validation.status };
    if (result.target) record.sourceId = result.target.sourceId;
    entry.decisions = [...(entry.decisions ?? []), record].slice(-10);
  }
  const byStatus = {};
  for (const { status } of rows) byStatus[status] = (byStatus[status] ?? 0) + 1;
  const summary = { total: rows.length, attempts, byStatus };
  const output = { schemaVersion: 1, mock, dryRun, healthGeneratedAt: at,
    upstreamCommit: report.upstreamCommit ?? null, sourceRevision, summary, rows };
  writeJson(args.out, output);
  if (!dryRun) writeJson(args.history, history);
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runWorker(process.argv.slice(2)).then(result => console.log(JSON.stringify(result.summary)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
