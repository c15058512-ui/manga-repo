#!/usr/bin/env node
// Static draft-PR checks only. Never run build scripts or model output on
// the runner holding credentials. Compilation belongs to isolated source CI.
import { readFileSync } from "node:fs";

const files = JSON.parse(process.env.REPAIR_FILES);
if (!files.length) throw new Error("Missing changed files");
for (const path of files) {
  const [, language, name] = path.split("/");
  const expected = "eu.kanade.tachiyomi.extension." + language + "." + name;
  const text = readFileSync(path, "utf8");
  const declarations = [...text.matchAll(/^\s*package\s+([\w.]+)\s*;?\s*$/gm)];
  const pkg = declarations[0]?.[1];
  if (declarations.length !== 1 || !(pkg === expected || pkg.startsWith(expected + ".")) ||
      /^(?:<<<<<<<|=======|>>>>>>>)/m.test(text) || /[\0\uFFFD]/.test(text)) {
    throw new Error("Invalid Kotlin package, encoding or conflict markers");
  }
}
