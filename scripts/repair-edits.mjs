// The only writable targets are existing Kotlin files shown to the model.
// Full-file replacements are disallowed; only exact search/replace hunks are accepted.
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const sourceBudget = 48 * 1024;
const themeBudget = 16 * 1024;
const reserved = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

export function modulePath(packageName) {
  const match = typeof packageName === "string" &&
    /^(?:eu\.kanade\.tachiyomi\.extension\.)?(\w+)\.(\w+)$/.exec(packageName);
  if (!match || reserved.test(match[1]) || reserved.test(match[2])) throw new Error("Invalid extension package");
  return `src/${match[1]}/${match[2]}`;
}

function kotlinPath(path, prefix) {
  return typeof path === "string" && path.startsWith(prefix) && path.length <= 512 &&
    /^(?:\w[\w-]*\/)*\w[\w-]*\.kt$/.test(path.slice(prefix.length)) &&
    !path.split("/").some(part => reserved.test(part));
}

export function readSources(sourceDir, packageName) {
  const module = modulePath(packageName);
  const prefix = `${module}/src/`;
  // Reject symlinked ancestors too, before reading any source into the prompt.
  let dir = sourceDir;
  for (const part of ["", ...prefix.slice(0, -1).split("/")]) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) throw new Error("Expected a regular source directory");
  }
  const paths = [];
  function visit(parent) {
    for (const entry of readdirSync(join(sourceDir, parent), { withFileTypes: true })) {
      const path = parent + entry.name;
      if (entry.isDirectory() && /^\w[\w-]*$/.test(entry.name)) visit(path + "/");
      if (entry.isFile() && kotlinPath(path, prefix)) paths.push(path);
    }
  }
  visit(prefix);
  const primary = path => basename(path, ".kt").toLowerCase() === basename(module).toLowerCase();
  paths.sort((a, b) => primary(b) - primary(a) || a.localeCompare(b));
  const files = [];
  let remaining = sourceBudget;
  for (const path of paths) {
    const file = join(sourceDir, path);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > remaining) continue;
    const content = readFileSync(file, "utf8");
    if (!content.trim() || /[\0\uFFFD]/.test(content)) continue;
    files.push({ path, content });
    remaining -= stat.size;
    if (files.length === 6) break;
  }
  if (!files.length) throw new Error("No eligible Kotlin files within the source budget");
  return files;
}

// Provide read-only base-class context from lib-multisrc/<theme>/src/ for subclasses.
// Returned entries are NEVER included in the writable `files` allowlist.
export function readThemeContext(sourceDir, files) {
  const themes = new Set();
  for (const file of files) {
    for (const match of file.content.matchAll(/import\s+eu\.kanade\.tachiyomi\.multisrc\.(\w+)\./g)) {
      if (!reserved.test(match[1])) themes.add(match[1]);
    }
  }
  const context = [];
  let remaining = themeBudget;
  for (const theme of themes) {
    const themeRoot = join(sourceDir, "lib-multisrc", theme, "src");
    if (!existsSync(themeRoot)) continue;
    try {
      if (!lstatSync(join(sourceDir, "lib-multisrc")).isDirectory() ||
          !lstatSync(join(sourceDir, "lib-multisrc", theme)).isDirectory() ||
          !lstatSync(themeRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    const basePrefix = `lib-multisrc/${theme}/src/`;
    const found = [];
    const visit = rel => {
      for (const entry of readdirSync(join(sourceDir, rel), { withFileTypes: true })) {
        const path = rel + entry.name;
        if (entry.isDirectory() && /^\w[\w-]*$/.test(entry.name)) visit(path + "/");
        if (entry.isFile() && /\.kt$/.test(entry.name) && !entry.name.startsWith(".")) found.push(path);
      }
    };
    visit(basePrefix);
    found.sort((a, b) => a.localeCompare(b));
    for (const path of found) {
      if (remaining <= 0) return context;
      const stat = lstatSync(join(sourceDir, path));
      if (!stat.isFile() || stat.size > remaining) continue;
      const content = readFileSync(join(sourceDir, path), "utf8");
      if (!content.trim() || /[\0\uFFFD]/.test(content)) continue;
      context.push({ path, content });
      remaining -= stat.size;
      if (context.length >= 2) return context;
    }
  }
  return context;
}

function exact(value, ...keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    keys.length === Object.keys(value).length && keys.every(key => Object.hasOwn(value, key));
}

function validText(text) {
  return typeof text === "string" && !/[\0\ud800-\udfff]/u.test(text) && Buffer.byteLength(text) <= sourceBudget;
}

export function parseProposal(value, packageName, files = []) {
  const prefix = `${modulePath(packageName)}/src/`;
  if (!exact(value, "summary", "edits") || typeof value.summary !== "string" || !value.summary.trim() ||
      value.summary.length > 512 || /[\x00-\x1f\x7f]/.test(value.summary) ||
      !Array.isArray(value.edits) || !value.edits.length || value.edits.length > 4) {
    throw new Error("Invalid proposal summary or edits");
  }
  const seen = new Set();
  for (const edit of value.edits) {
    if (!kotlinPath(edit?.path, prefix) || seen.has(edit.path.toLowerCase())) {
      throw new Error("Out-of-scope or duplicate Kotlin path");
    }
    seen.add(edit.path.toLowerCase());
    if (!exact(edit, "path", "hunks") || !Array.isArray(edit.hunks) || !edit.hunks.length ||
        edit.hunks.length > 12 || !edit.hunks.every(h => exact(h, "search", "replace") &&
          validText(h.search) && h.search.trim() && validText(h.replace) && h.search !== h.replace)) {
      throw new Error("Invalid Kotlin search/replace hunks (full-file replacements are not allowed)");
    }
  }
  if (files.length) changedFiles(value, files);
  return value;
}

export function changedFiles(proposal, files) {
  return proposal.edits.map(edit => {
    const original = files.find(file => file.path === edit.path)?.content;
    if (original === undefined) throw new Error("File was not supplied to the model");
    // Match against the original. Apply right to left so offsets and literal '$' stay intact.
    const matches = edit.hunks.map(({ search, replace }) => {
      const start = original.indexOf(search);
      if (start < 0 || start !== original.lastIndexOf(search)) throw new Error("Missing or ambiguous hunk");
      return { start, end: start + search.length, replace };
    }).sort((a, b) => b.start - a.start);
    let content = original;
    let next = original.length;
    for (const { start, end, replace } of matches) {
      if (end > next) throw new Error("Overlapping hunks");
      content = content.slice(0, start) + replace + content.slice(end);
      next = start;
    }
    if (!validText(content) || !content.trim() || content === original) throw new Error("Invalid or unchanged result");
    return { path: edit.path, content };
  });
}

function copySource(path) {
  const name = basename(path);
  if (name.startsWith(".") || /^(?:local\.properties|build)$|\.(?:jks|keystore|pem|key|p12|pfx)$/i.test(name)) return false;
  const stat = lstatSync(path);
  return stat.isDirectory() || stat.isFile();
}

function isLargeMonorepo(root) {
  const srcRoot = join(root, "src");
  if (!existsSync(srcRoot)) return false;
  let moduleCount = 0;
  for (const lang of readdirSync(srcRoot, { withFileTypes: true })) {
    if (!lang.isDirectory() || lang.name.startsWith(".")) continue;
    moduleCount += readdirSync(join(srcRoot, lang.name)).length;
    if (moduleCount > 20) return true;
  }
  return false;
}

function copyTargeted(root, cwd, targetModules) {
  cpSync(root, cwd, {
    recursive: true,
    filter: path => {
      if (path === root) return true;
      const rel = path.slice(root.length + 1).replace(/\\/g, "/");
      if (rel === "src") return true;
      if (rel.startsWith("src/")) {
        const parts = rel.split("/");
        if (parts.length === 2) return targetModules.some(m => m.startsWith(`src/${parts[1]}/`) || m === `src/${parts[1]}`);
        return targetModules.some(m => rel === m || rel.startsWith(m + "/")) && copySource(path);
      }
      return copySource(path);
    },
  });
}

export function validateProposal(sourceDir, proposal, files, command) {
  const changes = changedFiles(proposal, files);
  const root = realpathSync(sourceDir);
  const temp = mkdtempSync(join(tmpdir(), "manga-repair-"));
  const cwd = join(temp, "checkout");
  try {
    const targetModules = [...new Set(changes.map(c => c.path.split("/").slice(0, 3).join("/")))];
    if (isLargeMonorepo(root)) copyTargeted(root, cwd, targetModules);
    else cpSync(root, cwd, { recursive: true, filter: path => path === root || copySource(path) });
    for (const { path, content } of changes) {
      if (!kotlinPath(path, "") || !/^src\/\w+\/\w+\/src\//.test(path)) throw new Error("Invalid target path");
      const target = join(cwd, path);
      if (readFileSync(target, "utf8") !== files.find(file => file.path === path).content) {
        throw new Error("Source changed during repair");
      }
      // Ensure parent directory exists (defensive).
      if (!existsSync(dirname(target))) throw new Error("Missing target directory");
      writeFileSync(target, content);
    }
    if (!command) return { status: "not_run" };
    // Only the operator's command goes to the shell. Keep credentials and child output out of reports.
    const env = {
      HOME: temp, USERPROFILE: temp, TMPDIR: temp, TMP: temp, TEMP: temp,
      REPAIR_FILES: JSON.stringify(changes.map(file => file.path)),
    };
    for (const key of ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const result = spawnSync(command, {
      shell: true, env, cwd, stdio: "ignore", windowsHide: true, timeout: 120000, killSignal: "SIGKILL",
    });
    // A formatter may exit successfully after modifying the proposed patch.
    if (result.status === 0 && changes.some(({ path, content }) => readFileSync(join(cwd, path), "utf8") !== content)) {
      return { status: "failed", exitCode: 0, error: "Validation modified a target" };
    }
    return {
      status: result.status === 0 && !result.error ? "passed" : "failed",
      exitCode: result.status,
      ...(result.error ? { error: result.error.code } : {}),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
