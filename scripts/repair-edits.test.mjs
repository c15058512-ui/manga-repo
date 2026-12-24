import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changedFiles, modulePath, parseProposal, readSources, validateProposal } from "./repair-edits.mjs";

const pkg = "eu.kanade.tachiyomi.extension.en.example";
const path = "src/en/example/src/en/example/Example.kt";
const content = 'val list = ".series"\nval title = ".name"\n';
const files = [{ path, content }];
const edit = { path, hunks: [{ search: ".series", replace: ".entries" }] };
const proposal = { summary: "Change selector", edits: [edit] };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "repair-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(dir, "source");
  function write(name, value) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  }
  write(path, content);
  return { root, dir, write };
}

test("select a bounded set of Kotlin files in the exact module, prioritizing the primary class", t => {
  assert.equal(modulePath("en.example"), modulePath(pkg));
  for (const bad of ["../example", "en.example.foo", "x.y.en.example", "en.con", "en..", null]) {
    assert.throws(() => modulePath(bad));
  }
  const { root, write } = fixture(t);
  write("src/fr/example/src/Example.kt", "wrong language");
  write("src/en/example/src/.hidden.kt", "hidden");
  write("src/en/example/src/Big.kt", "x".repeat(50000));
  write("src/en/example/src/Script.kts", "wrong type");
  assert.deepEqual(readSources(root, pkg), files);
  for (let i = 0; i < 10; i++) write(`src/en/example/src/A${i}.kt`, "class A");
  const selected = readSources(root, pkg);
  assert.equal(selected.length, 6);
  assert.deepEqual(selected[0], files[0]);
});

test("reject symlinked module ancestors and omit linked directories from copies", t => {
  const { root, dir } = fixture(t);
  const external = join(dir, "external");
  mkdirSync(external);
  writeFileSync(join(external, "Secret.kt"), "secret");
  symlinkSync(external, join(root, "src/en/example/src/link"), "junction");
  symlinkSync(join(root, "src/en"), join(root, "src/fr"), "junction");
  assert.deepEqual(readSources(root, pkg), files);
  assert.throws(() => readSources(root, "fr.example"), /directory/);
  assert.equal(validateProposal(root, proposal, files,
    `node -e "process.exit(Number(require('fs').existsSync('src/en/example/src/link')))"`).status, "passed");
});

test("strict proposals only permit full content or hunks on allowed paths", () => {
  assert.deepEqual(parseProposal(proposal, pkg), proposal);
  const full = { ...proposal, edits: [{ path, content: "class Example" }] };
  assert.deepEqual(changedFiles(parseProposal(full, pkg, files), files), full.edits);
  for (const value of [
    null, {}, { ...proposal, summary: "" }, { ...proposal, cmd: "false" }, { ...proposal, edits: [] },
    ...[null, { path, content }, { path, content: " " }, { path, hunks: [] }, { path, hunks: [null] },
      { ...edit, content }, { ...edit, command: "true" }, { ...edit, path: "src/en/example/src/New.kt" },
      { path, hunks: [{ search: "", replace: "." }] }, { path, hunks: [{ search: ".series", replace: ".series" }] },
    ].map(item => ({ ...proposal, edits: [item] })),
    { ...proposal, edits: [edit, edit] },
  ]) assert.throws(() => parseProposal(value, pkg, files));
  for (const other of ["../src/Example.kt", "/src/en/example/src/Example.kt", "src/en/other/src/Example.kt",
    "src/en/example/src/../../Other.kt", "src/en/example/src/..\\Other.kt", "src/en/example/src/.git/Example.kt",
    "src/en/example/src/Example.kts", "src/en/example/src/NUL.kt", "src/en/example/src/Example.kt:bad.kt"]) {
    assert.throws(() => parseProposal({ ...proposal, edits: [{ ...edit, path: other }] }, pkg));
  }
});

test("hunks require unique, disjoint matches against the original and preserve Kotlin dollar signs", () => {
  function apply(...matches) {
    const hunks = matches.map(([search, replace]) => ({ search, replace }));
    return changedFiles(parseProposal({ ...proposal, edits: [{ path, hunks }] }, pkg, files), files)[0].content;
  }
  assert.equal(apply([".series", ".name"], [".name", "$1$&$title"]), 'val list = ".name"\nval title = "$1$&$title"\n');
  assert.throws(() => apply(["missing", "new"]), /Missing/);
  assert.throws(() => apply(["val", "var"]), /ambiguous/);
  assert.throws(() => apply([".series", "x"], ["series", "y"]), /Overlapping/);
  assert.throws(() => apply([content, ""]), /result/);
});

test("validation only changes the copy and withholds credentials and command output", t => {
  const { root, write } = fixture(t);
  write(".git/config", "private");
  write(".env", "private");
  write("local.properties", "private");
  write("validate.cjs", `
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    const [file] = JSON.parse(process.env.REPAIR_FILES);
    assert.equal(file, ${JSON.stringify(path)});
    assert.match(fs.readFileSync(file, "utf8"), /entries/);
    assert.equal(process.env.REPAIR_TEST_SECRET, undefined);
    for (const p of [".git", ".env", "local.properties"]) assert.ok(!fs.existsSync(p));
    console.log("private output");
  `);
  process.env.REPAIR_TEST_SECRET = "secret";
  t.after(() => { delete process.env.REPAIR_TEST_SECRET; });
  assert.deepEqual(validateProposal(root, proposal, files, "node validate.cjs"), { status: "passed", exitCode: 0 });
  assert.deepEqual(validateProposal(root, proposal, files, 'node -e "process.exit(3)"'), { status: "failed", exitCode: 3 });
  const modify = `node -e "require('fs').appendFileSync('${path}', 'extra')"`;
  assert.match(validateProposal(root, proposal, files, modify).error, /modified/);
  assert.equal(validateProposal(root, proposal, files).status, "not_run");
  assert.equal(readFileSync(join(root, path), "utf8"), content);
  write(path, "concurrent change");
  assert.throws(() => validateProposal(root, proposal, files), /Source changed/);
});
