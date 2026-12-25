// Decisions use the report's UTC night, not the time of a workflow rerun.
import { displayUrl, localOnly, parseUrl } from "./health-lib.mjs";

export const NIGHTLY_LIMIT = 5;
export const ATTEMPT_LIMIT = 2;
const runtime = ["popular", "search", "details", "chapters", "pages", "image"];
const challenged = c => ["challenge_suspected", "challenge"].includes(c.status) ||
  c.kind === "challenge" || c.code === 403;
const failed = c => !["ok", "skipped"].includes(c.status);

function publicUrl(value) {
  const url = parseUrl(value);
  if (!url || localOnly(url) || !["http:", "https:"].includes(url.protocol)) return null;
  return displayUrl(url);
}

function markFailure(state, date) {
  state.firstFailureDate ??= date;
  state.lastFailureDate = date;
}

export function flagChallenge(state, date) {
  state.flag = state.challengeDate && state.challengeDate !== date ? "needs-browser" : "challenge";
  state.challengeDate = date;
  state.clearNights = 0;
  delete state.lastClearDate;
  markFailure(state, date);
}

// Preserve prior failures through missing, skipped and home-only coverage.
function observeSource(source, state, date) {
  const { checks } = source;
  const entries = Object.entries(checks);
  const failures = entries.filter(([, c]) => failed(c) || challenged(c));
  const pending = new Set(state.failedSteps ?? []);
  for (const [step, c] of entries) {
    if (failed(c) || challenged(c)) pending.add(step);
    else if (c.status === "ok") {
      pending.delete(step);
      if (runtime.includes(step) && c.fixtureId) (state.passedFixtures ??= {})[step] = c.fixtureId;
    }
  }
  state.failedSteps = [...pending];
  if (!failures.length) {
    if (checks.home?.status === "ok" && !pending.size && entries.every(([, c]) => c.status === "ok")) {
      if (state.flag === "needs-browser") {
        if (state.lastClearDate !== date) state.clearNights = (state.clearNights ?? 0) + 1;
        state.lastClearDate = date;
        if (state.clearNights < 2) {
          return { deferred: "Await second healthy night to clear needs-browser" };
        }
      }
      Object.assign(state, { flag: "none", consecutiveFailedNights: 0, attempts: 0, deadNights: 0, clearNights: 0 });
      delete state.challengeDate;
      delete state.lastClearDate;
      delete state.pendingReview;
    }
    return {};
  }

  state.clearNights = 0;
  delete state.lastClearDate;
  if (state.lastFailureDate !== date) state.consecutiveFailedNights++;
  markFailure(state, date);
  if (failures.some(([, c]) => challenged(c))) {
    flagChallenge(state, date);
    return { challenge: true };
  }

  const home = checks.home;
  const dead = home && (["dns_error", "parked_or_empty", "dead_link"].includes(home.status) ||
    [404, 410].includes(home.code));
  if (dead) {
    if (state.lastDeadDate !== date) state.deadNights = (state.deadNights ?? 0) + 1;
    state.lastDeadDate = date;
  } else if (home && home.status !== "skipped") {
    state.deadNights = 0;
    delete state.lastDeadDate;
  }

  if (["challenge", "needs-browser", "dead", "needs-review"].includes(state.flag)) {
    return { human: "Unresolved source flag " + state.flag };
  }
  if (state.pendingReview) return { deferred: "Proposal awaiting review" };
  if (state.attempts >= ATTEMPT_LIMIT) {
    state.flag = "needs-review";
    return { human: "Incident attempt limit reached" };
  }
  const sourceId = String(source.id);
  if (dead) {
    if (state.deadNights < 3) return { deferred: "Await three failing nights" };
    const replacement = publicUrl(home.confirmedReplacementUrl);
    const original = publicUrl(home.url);
    if (home.confirmedDead === true && !replacement) state.flag = "dead";
    if (!original || !replacement || original === replacement || home.confirmedDead === true) {
      return { human: state.flag === "dead" ? "Confirmed dead source" : "Confirm canonical URL or site closure" };
    }
    return { candidate: { sourceId, step: "home", kind: "url_change", url: replacement, original } };
  }

  for (const [step, c] of failures) {
    if (!runtime.includes(step)) continue;
    const parser = ["parse", "structure"].includes(c.kind) ||
      (["empty", "image"].includes(c.kind) && c.selectorDrift === true);
    if (!parser || c.code !== 200 || home?.status !== "ok") continue;
    const url = publicUrl(c.url);
    if (!url || !c.fixtureId || !(c.previouslyPassed === true || state.passedFixtures?.[step] === c.fixtureId)) {
      return { human: "Missing failing page URL or previously passing fixture" };
    }
    return { candidate: { sourceId, step, kind: c.kind, url, fixtureId: c.fixtureId,
      error: String(c.error ?? "").slice(0, 200) } };
  }
  return { deferred: "No confirmed parser regression or URL move" };
}

export function triage(row, entry, at) {
  const date = at.slice(0, 10);
  const result = (status, reason) => ({ status, reason });
  if (entry.lastCheckedAt && Date.parse(entry.lastCheckedAt) >= Date.parse(at)) {
    return result("skipped", "Duplicate or out-of-order report");
  }
  entry.lastCheckedAt = at;
  entry.lastStatus = row.status;
  entry.versionCode = row.versionCode ?? null;
  entry.attempts ??= 0;
  entry.firstFailureDate ??= null;
  entry.lastFailureDate ??= null;
  entry.patchSummary ??= null;
  entry.sources ??= {};
  const signals = [];
  const ids = new Set();
  let maintenance = row.status === "invalid_structure" || row.structure?.status === "invalid_structure" ||
    ["apk", "jar"].some(key => row.assets?.[key] && row.assets[key].status !== "ok");
  for (const source of row.sources) {
    const id = String(source.id ?? "");
    if (!id || ids.has(id)) {
      maintenance = true;
      continue;
    }
    ids.add(id);
    const state = entry.sources[id] ??= { flag: "none", attempts: 0, consecutiveFailedNights: 0 };
    signals.push(observeSource(source, state, date));
  }
  if (row.status !== "ok" || maintenance || signals.some(s => Object.keys(s).length)) markFailure(entry, date);
  else if (ids.size && [...ids].every(id => {
    const s = entry.sources[id];
    return !s.failedSteps?.length && !s.consecutiveFailedNights && s.flag === "none";
  })) entry.attempts = 0;

  if (row.status === "challenge_suspected" || signals.some(s => s.challenge)) {
    return result("flagged_challenge", maintenance ? "Challenge and catalogue failure" : "Browser flow required");
  }
  if (maintenance) return result("needs_human", "Inspect catalogue, watchlist or release assets");
  // Check actionable candidates before reporting human escalation from an already-flagged sibling source.
  const candidate = signals.find(s => s.candidate)?.candidate;
  if (candidate) {
    if (Object.values(entry.sources).some(s => s.pendingReview)) return result("skipped", "Proposal awaiting review");
    if (entry.attempts >= ATTEMPT_LIMIT) return result("needs_human", "Package attempt limit reached");
    if (entry.lastAttemptDate === date) return result("skipped", "Already attempted this night");
    return { candidate };
  }
  const human = signals.find(s => s.human);
  if (human) return result("needs_human", human.human);
  return result("skipped", signals.find(s => s.deferred)?.deferred ?? "No actionable failure");
}
