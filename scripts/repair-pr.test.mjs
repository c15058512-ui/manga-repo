import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { publishRepairs } from "./repair-pr.mjs";

const source = fileURLToPath(new URL("./fixtures/extensions-source/", import.meta.url));
const repo = "reader/extensions-source";
const revision = "a".repeat(40);
const packageName = "eu.kanade.tachiyomi.extension.en.example";
const path = "src/en/example/src/Example.kt";
const branch = "repair/" + packageName;
const ref = "refs/heads/" + branch;
function report(replace = "article.new") {
  const proposal = { summary: "Restore selector", edits: [{ path, hunks: [{ search: "article.old", replace }] }] };
  return {
    schemaVersion: 1, mock: false, dryRun: false, sourceRevision: revision,
    rows: [{ packageName, status: "proposed", validation: { status: "passed" }, proposal }],
  };
}

// Keep GitHub and git completely offline, including on failing paths.
function fork() {
  const state = { revision, commits: [], refs: [], pulls: [], trees: [] };
  const request = (method, endpoint, body) => {
    assert.ok(endpoint.startsWith("repos/" + repo));
    const key = method + " " + endpoint.slice(("repos/" + repo).length);
    switch (key) {
      case "GET ": return { full_name: repo, default_branch: "main" };
      case "GET /git/ref/heads/main": return { object: { sha: state.revision } };
      case "GET /git/commits/" + state.revision: return { tree: { sha: "original" } };
      case "GET /git/matching-refs/heads/" + branch: return state.refs;
      case "GET /pulls?state=open&head=reader%3Arepair%2F" + packageName: return state.pulls;
      case "GET /pulls?state=closed&head=reader%3Arepair%2F" + packageName + "&per_page=5": return state.closed ?? [];
      case "GET /git/commits/" + state.refs[0]?.object.sha: return state.commits.at(-1);
      case "POST /git/trees":
        state.trees.push(body);
        return { sha: body.tree[0].content.includes("article.new") ? "first" : "second" };
      case "POST /git/commits":
        state.commits.push({ message: body.message, tree: { sha: body.tree }, parents: body.parents.map(sha => ({ sha })) });
        return { sha: "commit" + state.commits.length };
      case "POST /git/refs":
        assert.deepEqual(body, { ref, sha: "commit1" });
        state.refs.push({ ref, object: { sha: body.sha } });
        return;
      case "PATCH /git/" + ref:
        assert.deepEqual(body, { force: false, sha: "commit2" });
        state.refs[0].object.sha = state.pulls[0].head.sha = body.sha;
        return;
      case "POST /pulls":
        assert.equal(body.head, branch);
        assert.equal(body.base, "main");
        assert.equal(body.draft, true);
        state.pulls.push({ draft: true, base: { ref: "main" }, head: { sha: "commit1" }, html_url: "draft" });
        return state.pulls[0];
      default: assert.fail("Unexpected GitHub API call " + key);
    }
  };
  state.publish = data => publishRepairs(data, repo, source, request, () => data.sourceRevision);
  return state;
}

test("PR helper creates one draft, replays idempotently and fast-forwards changed proposals", () => {
  const f = fork();
  assert.deepEqual(f.publish(report()), ["draft"]);
  const [{ base_tree, tree }] = f.trees;
  assert.equal(base_tree, "original");
  assert.deepEqual(tree.map(t => t.path), [path]);
  assert.match(tree[0].content, /"article\.new"/);
  assert.deepEqual(f.publish(report()), ["draft"]);
  assert.equal(f.commits.length, 1);
  assert.deepEqual(f.publish(report("li.series")), ["draft"]);
  assert.equal(f.pulls.length, 1);
  assert.deepEqual(f.commits[1].parents, [{ sha: "commit1" }]);
  assert.equal(f.refs[0].object.sha, "commit2");
});

test("PR helper refuses stale reports, then includes the new fork base in refreshed ancestry", () => {
  const f = fork();
  f.publish(report());
  f.revision = "b".repeat(40);
  assert.throws(() => f.publish(report()), /default branch changed/);
  assert.equal(f.commits.length, 1);
  f.publish({ ...report(), sourceRevision: f.revision });
  assert.deepEqual(f.commits[1].parents, [{ sha: "commit1" }, { sha: f.revision }]);
  assert.equal(f.pulls.length, 1);
});

test("PR helper rejects human changes and promoted PRs", () => {
  const f = fork();
  f.publish(report());
  f.commits[0].message = "Maintainer follow-up";
  assert.throws(() => f.publish(report("li.series")), /human edits/);
  f.pulls[0].draft = false;
  assert.throws(() => f.publish(report("li.series")), /promoted/);
  assert.equal(f.trees.length, 1);
});

test("PR helper refuses to reopen a closed repair proposal", () => {
  const f = fork();
  f.closed = [{ merged_at: null, head: { sha: "old" }, body: "<!-- manga-reader:repair-tree:first -->" }];
  assert.throws(() => f.publish(report()), /closed repair proposal/);
  assert.equal(f.pulls.length, 0);
});

test("PR helper never contacts GitHub for mock, dry, stale, invalid or unvalidated proposals", () => {
  let calls = 0;
  const publish = (data, target = repo) => publishRepairs(data, target, source, () => calls++, () => revision);
  for (const target of ["OWNER/extensions-source", "Keiyoushi/extensions-source", "../x", "abc/.."]) {
    assert.throws(() => publish(report(), target), /fork/);
  }
  for (const field of ["mock", "dryRun"]) assert.throws(() => publish({ ...report(), [field]: true }), /live/);
  assert.throws(() => publish({ ...report(), sourceRevision: "b".repeat(40) }), /checkout/);
  const bad = report();
  bad.rows[0].proposal.edits[0].path = "src/en/other/src/Example.kt";
  assert.throws(() => publish(bad), /scope/);
  bad.rows[0].validation.status = "failed";
  assert.deepEqual(publish(bad), []);
  assert.equal(calls, 0);
});
