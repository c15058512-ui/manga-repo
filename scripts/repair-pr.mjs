#!/usr/bin/env node
// Only the checked-in worker and gh run with the fork token. Rebuild the proposed
// tree from the clean base, never from a validator's working directory.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readJson } from "./health-lib.mjs";
import { changedFiles, parseProposal, readSources } from "./repair-edits.mjs";

function gh(method, endpoint, body) {
  const args = ["api", "--method", method, endpoint];
  if (body) args.push("--input", "-");
  return JSON.parse(execFileSync("gh", args, {
    encoding: "utf8", input: JSON.stringify(body), timeout: 30000,
  }));
}

function checkoutRevision(dir) {
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  if (git("status", "--porcelain", "--untracked-files=all", "--ignored")) {
    throw new Error("Expected a clean source checkout");
  }
  return git("rev-parse", "HEAD");
}

function upsert({ api, owner, base, revision, baseTree, run }, { packageName, changes }) {
  const branch = `repair/${packageName}`;
  if (branch === base) throw new Error("Cannot target the default branch");
  const ref = `refs/heads/${branch}`;
  const refs = api("GET", `/git/matching-refs/heads/${branch}`);
  const head = refs.find(r => r.ref === ref)?.object.sha;
  const encodedHead = encodeURIComponent(owner + ":" + branch);
  const [pr] = api("GET", `/pulls?state=open&head=${encodedHead}`);
  if (pr && (!pr.draft || pr.head.sha !== head || pr.base.ref !== base)) {
    throw new Error("Draft was promoted or changed, review manually");
  }
  const previous = head && api("GET", `/git/commits/${head}`);
  const marker = (baseSha, treeSha) => `MangaReader-Repair: ${packageName} ${baseSha} ${treeSha}`;
  const oldBase = previous?.message.match(/ ([a-f0-9]{40}) [^\s]+$/)?.[1];
  if (previous && (!oldBase || !previous.message.endsWith("\n" + marker(oldBase, previous.tree.sha)))) {
    throw new Error("Refusing to overwrite an unrecognized branch or human edits");
  }

  const { sha: tree } = api("POST", "/git/trees", {
    base_tree: baseTree,
    tree: changes.map(file => ({ ...file, mode: "100644", type: "blob" })),
  });
  if (!pr) {
    const closed = api("GET", `/pulls?state=closed&head=${encodedHead}&per_page=5`);
    const rejected = Array.isArray(closed) && closed.some(c =>
      !c.merged_at && (c.head?.sha === head || c.body?.includes(`tree:${tree}`)),
    );
    if (rejected) {
      throw new Error("Refusing to reopen a closed repair proposal");
    }
  }
  const title = `Repair ${packageName}`;
  if (tree !== previous?.tree.sha || oldBase !== revision) {
    const parents = head ? [head] : [revision];
    // Include a new base in ancestry so the PR diff excludes unrelated upstream changes.
    if (head && head !== revision && oldBase !== revision) parents.push(revision);
    const message = [title, run, marker(revision, tree)].filter(Boolean).join("\n\n");
    const { sha } = api("POST", "/git/commits", { tree, message, parents });
    // A non-fast-forward race fails instead of replacing another writer's work.
    if (head) api("PATCH", `/git/refs/heads/${branch}`, { sha, force: false });
    else api("POST", "/git/refs", { ref, sha });
  }
  // Pushing a new head updates an open PR without overwriting reviewer notes.
  if (pr) return pr.html_url;
  const body = [
    "Automated proposal. Review the Kotlin diff, rebuild both formats and verify the failing fixture and regressions before release.",
    run && `Initial repair report in ${run}`,
    `<!-- manga-reader:repair-tree:${tree} -->`,
  ].filter(Boolean).join("\n\n");
  return api("POST", "/pulls", { title, body, base, head: branch, draft: true }).html_url;
}

export function publishRepairs(report, repo, sourceDir, request = gh, revisionOf = checkoutRevision) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || /^(owner|keiyoushi)\/|\/\.{1,2}$/i.test(repo)) {
    throw new Error("Configure an extensions-source fork");
  }
  if (report.schemaVersion !== 1 || report.mock !== false || report.dryRun !== false || !Array.isArray(report.rows)) {
    throw new Error("Expected a live repair report");
  }
  const rows = report.rows.filter(row => row.status === "proposed" && row.validation?.status === "passed");
  if (!rows.length) return [];
  const revision = report.sourceRevision;
  if (!/^[a-f0-9]{40}$/.test(revision) || revisionOf(sourceDir) !== revision) {
    throw new Error("Source checkout differs from the repair report");
  }
  const repairs = rows.map(({ packageName, proposal }) => {
    const files = readSources(sourceDir, packageName);
    return { packageName, changes: changedFiles(parseProposal(proposal, packageName, files), files) };
  });
  const api = (method, path, body) => request(method, `repos/${repo}${path}`, body);
  const { default_branch: base, full_name: name } = api("GET", "");
  if (name.toLowerCase() !== repo.toLowerCase() || api("GET", `/git/ref/heads/${base}`).object.sha !== revision) {
    throw new Error("Source fork or default branch changed, regenerate the proposals");
  }
  const baseTree = api("GET", `/git/commits/${revision}`).tree.sha;
  const owner = repo.split("/")[0];
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  const run = GITHUB_RUN_ID && `https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
  const urls = [], failures = [];
  for (const repair of repairs) {
    try {
      urls.push(upsert({ api, owner, base, revision, baseTree, run }, repair));
    } catch (error) {
      failures.push(`${repair.packageName} - ${error.message}`);
    }
  }
  if (failures.length) throw new Error([...urls, ...failures].join("\n"));
  return urls;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: {
      report: { type: "string" }, repo: { type: "string" }, "source-dir": { type: "string" },
    } });
    if (!values.report || !values.repo || !values["source-dir"] || !process.env.GH_TOKEN) {
      throw new Error("Set GH_TOKEN and supply --report <file> --repo <owner/name> --source-dir <checkout>");
    }
    for (const url of publishRepairs(readJson(values.report), values.repo, values["source-dir"])) console.log(url);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
