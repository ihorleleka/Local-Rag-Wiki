#!/usr/bin/env node

const { spawn, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { isDeepStrictEqual } = require("util");

const PACKAGE_ROOT = path.resolve(__dirname, "..");
const AGENTS_POLICY_BEGIN = "<!-- BEGIN WIKI-KIT MANAGED WIKI POLICY -->";
const AGENTS_POLICY_END = "<!-- END WIKI-KIT MANAGED WIKI POLICY -->";
const GITATTRIBUTES_BEGIN = "# BEGIN WIKI-KIT MANAGED LINE ENDINGS";
const GITATTRIBUTES_END = "# END WIKI-KIT MANAGED LINE ENDINGS";
// Package layout: skills/ holds the APM-installable skill, runtime/ holds the
// MCP runner that `wiki-kit mcp` launches straight from the installed package.
const SKILLS_SOURCE = path.join(PACKAGE_ROOT, "skills");
const RUNNER_PATH = path.join(PACKAGE_ROOT, "runtime", "run-wiki-manager.mcp.js");
const CONTRACT_PATH = path.join(PACKAGE_ROOT, "runtime", "wiki-manager-contract.js");
const RETIRED_POLICY_FILES = ["AGENTS.md", "CLAUDE.md"];
const LEGACY_MARKER_FILE = ".wiki-kit-install.json";
const SKILL_COPIES = [
  { dir: ".agents/skills/wiki", files: ["SKILL.md", "references/authoring.md", "references/recovery.md", "agents/openai.yaml"] },
  { dir: ".claude/skills/wiki", files: ["SKILL.md", "references/authoring.md", "references/recovery.md"] },
];
const LEGACY_SKILL_DIRS = [
  "initialize-wiki",
  "migrate-wiki",
  "retrieve-knowledge",
  "wiki-maintenance",
];
// Phrases that nobody else would write, with single spaces. Every released version of
// a file has one of them, a skill file at least two in different places, so that an
// edited copy is still known. A file without any belongs to the user.
const SHIPPED_TEXT = {
  "SKILL.md": [
    "the user mentions wiki, knowledge base, packets, schema reports",
    "packets are generated retrieval artifacts.",
    "holds short authored notes about contracts, decisions, rules, and runbooks",
    "`evidence_state: changed_since_verification` only means anchored files changed",
  ],
  "references/authoring.md": [
    "# Wiki Authoring Reference",
    "not automatically authoritative for current behavior after implementation and verification",
    "A note that grows into a list of every class or endpoint is an inventory",
  ],
  "references/recovery.md": ["Load this when `wiki-manager` is configured", "do not switch to local files silently"],
  "agents/openai.yaml": [
    "Packet-first wiki retrieval and maintenance",
    "Use $wiki to route repository knowledge work",
    "Find, trust and maintain project wiki notes",
    "Use $wiki to look up the project knowledge this task depends on",
  ],
  "run-wiki-manager.mcp.js": ["// Docker image (and tag) that provides the kb-service MCP knowledge service."],
  "wiki-manager-contract.js": ["// Single source of truth for the shared release version. Both kb-service and"],
  "wiki-manager-manifest.js": ["// Static MCP manifest for the wiki-manager stdio runner."],
  "update-wiki-kit.cmd": ["const marker=path.resolve(process.argv[1],'.wiki-kit-install.json')"],
  "update-wiki-kit.sh": ["const marker=path.resolve(process.argv[1],'.wiki-kit-install.json')"],
  "README.md": [
    "This directory is the managed local runner payload for the repository wiki.",
    "Managed files for this repository's project wiki.",
  ],
  ".dsh/README.md": [
    "Local-Rag-Wiki supports two complementary DSH installation modes:",
    "Local-Rag-Wiki installs its DSH workspace assets in this `.dsh/` directory:",
    "These files connect DeepSeek Harness to this repository's wiki service.",
  ],
  ".dsh/.dsh-mcp-client.js": ["Workspace-delivered fork of @deepseek-ai/dsh-mcp-client"],
};
const CLAUDE_MANAGED_ENV = { MCP_TIMEOUT: "150000" };
const VSCODE_MANAGED_SETTINGS = { "chat.mcp.autostart": "newAndOutdated" };
const {
  COMPATIBILITY,
  DEFAULT_IMAGE,
  classifyCompatibility,
  deriveResourceNames,
  resolveDockerCommand,
} = require(CONTRACT_PATH);
const { compareVersions, dismissUpdate, repositoryKey } = require(path.join(PACKAGE_ROOT, "runtime", "update-check.js"));
const { RELEASED_SKILL_FILES, hashSkillFile } = require(path.join(PACKAGE_ROOT, "runtime", "released-skill-files.js"));
const { APM_PACKAGE, LOCK_FILE, findApmInstall, isLockUnreadable, lockedServer, pinnedVersion, runApm } = require(path.join(PACKAGE_ROOT, "runtime", "apm-install.js"));
let packageMetadata = null;
let dockerCommand = null;
let dockerRepositoryRoot = process.cwd();

function readPackageMetadata() {
  if (packageMetadata !== null) return packageMetadata;
  const manifestPath = path.join(PACKAGE_ROOT, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  packageMetadata = {
    name: manifest.name,
    version: manifest.version,
  };
  return packageMetadata;
}

// Cuts the blocks earlier versions wrote between two marker lines, with each
// block's own line break. Old versions appended a block after one blank line, so
// a block at the end of the file takes that line with it. Nothing else changes.
function cutManagedBlocks(content, begin, end) {
  const block = new RegExp(`(^|\\n)${begin}\\r?\\n(?:(?!${begin})[\\s\\S])*?${end}[ \\t]*(?:\\r?\\n|$)`);
  let rest = content;
  for (let match = block.exec(rest); match; match = block.exec(rest)) {
    rest = cutRange(rest, match.index + match[1].length, match.index + match[0].length);
  }
  return rest;
}

function cutRange(content, start, end) {
  const before = content.slice(0, start);
  const after = content.slice(end);
  return after ? before + after : before.replace(/(\r?\n)\r?\n$/, "$1");
}

// Earlier versions shipped a managed policy section in AGENTS.md and an
// @AGENTS.md import in CLAUDE.md. The kit no longer ships either file: the skill
// and the MCP server instructions carry the workflow. Remove only our managed
// text; delete the file when nothing else remains.
function stripManagedPolicy(existing) {
  const stripped = cutManagedBlocks(existing, AGENTS_POLICY_BEGIN, AGENTS_POLICY_END);
  if (stripped !== existing) return stripped;
  const signature = "This repository uses `$wiki` as the governed project knowledge workflow.";
  const finalSentence =
    "Keep responses concise by default: changed files, verification, and decision-changing context.";
  const signatureIndex = existing.indexOf(signature);
  const finalIndex = signatureIndex === -1 ? -1 : existing.indexOf(finalSentence, signatureIndex);
  if (signatureIndex === -1 || finalIndex === -1) return existing;
  const blockStart = existing.lastIndexOf("## Knowledge Governance", signatureIndex);
  if (blockStart === -1 || (blockStart > 0 && existing[blockStart - 1] !== "\n")) return existing;
  const finalLineEnd = existing.indexOf("\n", finalIndex + finalSentence.length);
  return cutRange(existing, blockStart, finalLineEnd === -1 ? existing.length : finalLineEnd + 1);
}

function isShipped(name, text) {
  const words = text.replace(/\s+/g, " ");
  return SHIPPED_TEXT[name].some((phrase) => words.includes(phrase));
}

// The markers are ASCII, so the file is handled as latin1: every byte outside the
// cut comes back unchanged, whatever the file's encoding. Returns null without one.
function planRetiredText(targetRoot, name, strip) {
  const file = path.join(targetRoot, name);
  return naming(name, () => {
    if (!fs.existsSync(file)) return null;
    const from = fs.readFileSync(file);
    const existing = from.toString("latin1");
    const stripped = strip(existing);
    if (stripped === existing) return null;
    return { name, file, from, ...(stripped.trim() ? { content: Buffer.from(stripped, "latin1") } : { remove: true }) };
  });
}

function naming(name, action) {
  try {
    return action();
  } catch (error) {
    throw new Error(`${name}: ${error.message}`);
  }
}

// Only the system's own lookup follows a link before the `..` behind it on every
// Node version; fs.realpathSync works on the text of a link.
const realPath = (file) => fs.realpathSync.native(file);

// Where a write to `file` ends up: links are followed, also in missing folders and to
// a missing file. The result has no link and no `..` left, so writing there goes there.
function writeTarget(file) {
  if (fs.existsSync(file)) return realPath(file);
  if (path.dirname(file) === file) return file;
  const directory = writeTarget(path.dirname(file));
  const place = path.join(directory, path.basename(file));
  let link;
  try { link = fs.readlinkSync(place); } catch { return place; }
  // One step at a time: a `..` leaves the folder a link led to, not the link's own.
  const { root } = path.parse(link);
  const steps = link.slice(root.length).split(process.platform === "win32" ? /[\\/]/ : "/");
  return steps.reduce((from, step) => {
    if (step === "..") return path.dirname(from);
    return step === "" || step === "." ? from : writeTarget(path.join(from, step));
  }, root ? path.resolve(directory, root) : directory);
}

function retryBusy(action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      // Virus scanners and indexers hold a new file for a moment on Windows.
      if (attempt === 5 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

function quietly(action) {
  try { return action(); } catch { return null; }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

// Applies { name, file, from, content | remove, replaceReadOnly } entries together;
// `from` holds the bytes an entry was planned from, or null for a new file. First a
// temporary file beside each target proves that there is room and that the folder can
// be used. Then the targets change one after the other. When one refuses, or was
// edited meanwhile, those before it are put back. `checkOnly` ends after the first
// step, which finds almost every reason to stop, and leaves nothing behind.
function applyChanges(changes, { checkOnly = false } = {}) {
  const inPlace = process.platform === "win32";
  const temporary = [];
  const folders = [];
  const done = [];
  const written = new Map(); // by real path: one file can have two names
  const temporaryName = (target) => {
    temporary.push(`${target}.wiki-kit-${process.pid}-${temporary.length}.tmp`);
    return temporary.at(-1);
  };
  const stage = (target, content, stat) => {
    const temp = temporaryName(target);
    fs.writeFileSync(temp, content, { flag: "wx", mode: stat ? 0o600 : 0o666 });
    if (stat) {
      // Only root can keep a foreign owner.
      quietly(() => fs.chownSync(temp, stat.uid, stat.gid));
      fs.chmodSync(temp, stat.mode);
    }
    return temp;
  };
  const overwrite = (target, content) => retryBusy(() => {
    fs.writeFileSync(target, content, { flag: "r+" });
    fs.truncateSync(target, content.length);
  });
  const same = (left, right) => left === right || Boolean(left && right && left.equals(right));
  const discard = (kept = []) => {
    for (const temp of temporary.filter((file) => !kept.includes(file))) quietly(() => fs.rmSync(temp, { force: true }));
    for (const folder of folders.sort((a, b) => b.length - a.length)) quietly(() => fs.rmdirSync(folder));
  };
  try {
    const staged = changes.map((change) => naming(change.name, () => {
      const target = change.remove ? change.file : writeTarget(change.file);
      const stat = fs.existsSync(target) ? fs.statSync(target) : null;
      const readOnly = Boolean(stat) && !(stat.mode & 0o200);
      const step = { ...change, target, stat, readOnly, place: stat ? realPath(target) : target };
      if (stat && !(readOnly && change.replaceReadOnly)) fs.closeSync(fs.openSync(target, "r+"));
      if (change.remove) {
        fs.accessSync(path.dirname(target), fs.constants.W_OK);
        return { ...step, temp: temporaryName(target) };
      }
      step.content = Buffer.from(change.content);
      for (let dir = path.dirname(target); !fs.existsSync(dir); dir = path.dirname(dir)) folders.push(dir);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // On Windows a renamed file gets the permissions of its folder and loses its
      // attributes and hard links, so an existing one is written in place. Its content
      // may be private; the temporary file only has the same size.
      if (stat && inPlace) return { ...step, temp: stage(target, crypto.randomBytes(step.content.length)) };
      return { ...step, temp: stage(target, step.content, readOnly ? null : stat) };
    }));
    if (checkOnly) {
      discard();
      return;
    }
    for (const step of staged) {
      const { name, target, stat, temp, place } = step;
      naming(name, () => {
        step.before = fs.existsSync(target) ? fs.readFileSync(target) : null;
        const expected = written.has(place) ? written.get(place) : step.from;
        if (!same(step.before, expected) && !same(step.before, step.content)) {
          throw new Error("the file changed while wiki-kit was working; run this again");
        }
        if (step.remove) {
          retryBusy(() => fs.renameSync(target, temp));
        } else if (stat && inPlace) {
          done.push(step); // a failed write may have changed it already
          quietly(() => fs.rmSync(temp));
          if (step.readOnly) fs.chmodSync(target, stat.mode | 0o200);
          overwrite(target, step.content);
        } else {
          retryBusy(() => fs.renameSync(temp, target));
        }
        if (!done.includes(step)) done.push(step);
        written.set(place, step.remove ? null : step.content);
      });
    }
  } catch (error) {
    const lost = [];
    const kept = [];
    for (const { name, target, stat, temp, remove, before } of done.reverse()) {
      try {
        if (remove) {
          retryBusy(() => fs.renameSync(temp, target));
        } else if (!before) {
          fs.rmSync(target, { force: true });
        } else if (inPlace) {
          overwrite(target, before);
          fs.chmodSync(target, stat.mode);
        } else {
          fs.renameSync(stage(target, before, stat), target);
        }
      } catch {
        lost.push(name);
        if (remove) kept.push(temp);
      }
    }
    discard(kept);
    throw new Error(lost.length > 0 ? `${error.message}; already changed: ${lost.join(", ")}` : `${error.message}; nothing was changed`);
  }
  for (const temp of temporary) quietly(() => fs.rmSync(temp, { force: true }));
}

// A killed install leaves its temporary files behind. With `stayInside`, a folder
// linked to a place outside the repository is not touched.
function removeAbandonedFiles(targetRoot, { stayInside = false } = {}) {
  const managed = [...CONFIG_EDITS.map(({ file }) => file), ...SKILL_COPIES.flatMap(({ dir, files }) => files.map((file) => `${dir}/${file}`))];
  for (const dir of new Set([".", ".agents", ".dsh", ...managed.map((file) => path.posix.dirname(file))])) {
    if (stayInside && !quietly(() => isInside(realPath(targetRoot), realPath(path.join(targetRoot, dir))))) continue;
    for (const name of quietly(() => fs.readdirSync(path.join(targetRoot, dir))) || []) {
      const pid = name.match(/^.+\.wiki-kit-(\d+)-\d+\.tmp$/)?.[1];
      if (pid && !isRunning(Number(pid))) quietly(() => fs.rmSync(path.join(targetRoot, dir, name)));
    }
  }
}

// Config files belong to the user. Every edit below replaces or inserts single
// values in the original text, so comments, order, indentation, line endings
// and a byte order mark stay as they are.
function readConfigText(file, bytes = fs.readFileSync(file)) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
    throw new Error("the file is not valid UTF-8");
  }
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { bom, text: text.slice(bom.length) };
}

// Computes one config edit without writing it, so that every file is known to be
// usable before the first one changes. Returns null when nothing would change.
function planConfigEdit(targetRoot, relativePath, edit) {
  const file = path.join(targetRoot, relativePath);
  return naming(relativePath, () => {
    const toml = relativePath.endsWith(".toml");
    const exists = fs.existsSync(file);
    const from = exists ? fs.readFileSync(file) : null;
    const { bom, text } = exists ? readConfigText(file, from) : { bom: "", text: "" };
    const updated = edit(toml || text.trim() ? text : "{}\n");
    if (toml) codexWikiManagerEntry(updated);
    else parseJsonc(updated);
    if (exists && (updated === text || !text.trim() && updated === "{}\n")) return null;
    return { name: relativePath, file, from, content: bom + updated };
  });
}

function readJsonConfig(file) {
  return parseJsonc(readConfigText(file).text).value;
}

function endOfLine(content) {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function scanJsonc(content) {
  const tokens = [];
  let index = 0;
  while (index < content.length) {
    const char = content[index];
    if (/[ \t\r\n]/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "/" && content[index + 1] === "/") {
      index = content.indexOf("\n", index + 2);
      if (index === -1) break;
      continue;
    }
    if (char === "/" && content[index + 1] === "*") {
      const end = content.indexOf("*/", index + 2);
      if (end === -1) throw new Error("unterminated JSONC block comment");
      index = end + 2;
      continue;
    }
    if (char === '"') {
      const start = index;
      index += 1;
      let escaped = false;
      while (index < content.length) {
        const current = content[index];
        index += 1;
        if (escaped) escaped = false;
        else if (current === "\\") escaped = true;
        else if (current === '"') break;
      }
      const raw = content.slice(start, index);
      tokens.push({ type: "scalar", start, end: index, value: JSON.parse(raw) });
      continue;
    }
    if ("{}[]:,".includes(char)) {
      tokens.push({ type: char, start: index, end: index + 1 });
      index += 1;
      continue;
    }
    const start = index;
    do index += 1; while (index < content.length && !/[\s{}\[\]:,"\/]/.test(content[index]));
    tokens.push({ type: "scalar", start, end: index, value: JSON.parse(content.slice(start, index)) });
  }
  return tokens;
}

// Parses JSON with comments and trailing commas into nodes that carry both the
// value and its position in the text.
function parseJsonc(content) {
  const tokens = scanJsonc(content);
  let cursor = 0;
  function parseValue() {
    const token = tokens[cursor];
    cursor += 1;
    if (token?.type === "scalar") return token;
    if (token?.type !== "{" && token?.type !== "[") throw new Error("malformed JSON: a value is missing");
    const isObject = token.type === "{";
    const close = isObject ? "}" : "]";
    const node = { type: isObject ? "object" : "array", start: token.start, items: [], properties: new Map(), comma: null };
    while (tokens[cursor]?.type !== close) {
      if (isObject) {
        const key = tokens[cursor];
        if (typeof key?.value !== "string" || tokens[cursor + 1]?.type !== ":") throw new Error("malformed JSON object");
        cursor += 2;
        node.properties.set(key.value, { key, value: parseValue() });
      } else {
        node.items.push(parseValue());
      }
      node.last = tokens[cursor - 1];
      node.comma = tokens[cursor]?.type === "," ? tokens[cursor] : null;
      if (node.comma) cursor += 1;
      else if (tokens[cursor]?.type !== close) throw new Error(`malformed JSON: expected "," or "${close}"`);
    }
    node.close = tokens[cursor].start;
    node.end = tokens[cursor].end;
    node.value = isObject
      ? Object.fromEntries([...node.properties].map(([key, property]) => [key, property.value.value]))
      : node.items.map((item) => item.value);
    cursor += 1;
    return node;
  }
  const root = parseValue();
  if (cursor !== tokens.length) throw new Error("malformed JSON: unexpected content after the root value");
  if (root.type !== "object") throw new Error("the root must be a JSON object");
  return root;
}

function lineIndentAt(content, offset) {
  const lineStart = content.lastIndexOf("\n", offset - 1) + 1;
  return content.slice(lineStart, offset).match(/^[ \t]*/)[0];
}

function renderJsonValue(content, value, indent) {
  const unit = content.match(/\n([ \t]+)"/)?.[1] || "  ";
  return JSON.stringify(value, null, unit).replace(/\n/g, `${endOfLine(content)}${indent}`);
}

function setJsoncPath(content, propertyPath, value) {
  let parent = parseJsonc(content);
  for (let depth = 0; depth < propertyPath.length; depth += 1) {
    const property = parent.properties.get(propertyPath[depth]);
    if (!property) {
      const nested = propertyPath.slice(depth + 1).reduceRight((inner, key) => ({ [key]: inner }), value);
      return insertJsoncProperty(content, parent, propertyPath[depth], nested);
    }
    if (depth === propertyPath.length - 1) return replaceJsoncValue(content, property.value, value);
    if (property.value.type !== "object") throw new Error(`"${propertyPath.slice(0, depth + 1).join(".")}" is not an object`);
    parent = property.value;
  }
  return content;
}

// Lists of equal length are updated item by item: a version bump then touches
// nothing but the version.
function replaceJsoncValue(content, node, value) {
  if (isDeepStrictEqual(node.value, value)) return content;
  if (Array.isArray(value) && node.type === "array" && node.items.length === value.length) {
    return value.reduceRight((text, item, index) => replaceJsoncValue(text, node.items[index], item), content);
  }
  const singleLine = !content.slice(node.start, node.end).includes("\n");
  const rendered = Array.isArray(value) && singleLine
    ? `[${value.map((item) => JSON.stringify(item)).join(", ")}]`
    : renderJsonValue(content, value, lineIndentAt(content, node.start));
  return `${content.slice(0, node.start)}${rendered}${content.slice(node.end)}`;
}

function insertJsoncProperty(content, parent, key, value) {
  const eol = endOfLine(content);
  const property = (rendered) => `${JSON.stringify(key)}: ${rendered}`;
  const comma = parent.last && !parent.comma ? "," : "";
  const lastEnd = parent.last ? parent.last.end : parent.start + 1;
  const head = `${content.slice(0, lastEnd)}${comma}`;
  const between = content.slice(lastEnd, parent.close);
  const tail = between.match(/[ \t\r\n]*$/)[0];
  const kept = between.slice(0, between.length - tail.length);
  const rest = content.slice(parent.close);
  if (parent.last && !content.slice(parent.start, parent.close).includes("\n")) {
    return `${head}${kept} ${property(JSON.stringify(value))}${tail}${rest}`;
  }

  const unit = content.match(/\n([ \t]+)"/)?.[1] || "  ";
  const parentIndent = lineIndentAt(content, parent.start);
  const first = [...parent.properties.values()][0];
  const firstIndent = first && content.slice(0, first.key.start).match(/\n([ \t]*)$/)?.[1];
  const indent = firstIndent ?? `${parentIndent}${unit}`;
  const line = `${indent}${property(renderJsonValue(content, value, indent))}${eol}`;
  const closingLine = tail.lastIndexOf("\n") + 1;
  return closingLine > 0
    ? `${head}${kept}${tail.slice(0, closingLine)}${line}${tail.slice(closingLine)}${rest}`
    : `${head}${kept}${tail}${eol}${line}${parentIndent}${rest}`;
}

// Removes one list item with its comma and the whitespace that follows it.
function removeJsoncItem(content, list, index) {
  const { start, end } = list.items[index];
  const next = list.items[index + 1];
  if (next) return `${content.slice(0, start)}${content.slice(end).replace(/^[ \t\r\n]*,[ \t\r\n]*/, "")}`;
  const previousEnd = list.items[index - 1].end;
  return `${content.slice(0, previousEnd)}${content.slice(previousEnd, start).replace(/^[ \t\r\n]*,[ \t\r\n]*/, "")}${content.slice(end)}`;
}

// Reads the structure of a TOML document: one entry per table header and per
// key, with the key's full path and the position of its value.
function scanToml(content) {
  const entries = [];
  let index = 0;
  const fail = (message) => {
    throw new Error(`malformed TOML on line ${content.slice(0, index).split("\n").length}: ${message}`);
  };
  const take = (pattern) => {
    pattern.lastIndex = index;
    const match = pattern.exec(content);
    if (!match) return null;
    index = pattern.lastIndex;
    return match[0];
  };
  const skipSpace = () => take(/[ \t]*/y);
  const skipBlank = () => take(/(?:[ \t\r\n]|#[^\n]*)*/y);

  function readString() {
    const start = index;
    const quote = content[index];
    const multiline = content.startsWith(quote.repeat(3), index);
    const pattern = quote === '"'
      ? (multiline ? /"""(?:[^\\]|\\[\s\S])*?"""(?!")/y : /"(?:[^"\\\r\n]|\\[^\r\n])*"/y)
      : (multiline ? /'''[\s\S]*?'''(?!')/y : /'[^'\r\n]*'/y);
    const raw = take(pattern);
    if (raw === null) fail("unterminated string");
    let value;
    if (!multiline && quote === "'") value = raw.slice(1, -1);
    else if (!multiline) {
      try { value = JSON.parse(raw); } catch { /* A TOML-only escape: never one of our values. */ }
    }
    return { start, end: index, value };
  }

  function readKey() {
    const start = index;
    const keyPath = [];
    let lastStart;
    do {
      skipSpace();
      lastStart = index;
      if (content[index] === '"' || content[index] === "'") {
        const part = readString();
        keyPath.push(part.value ?? content.slice(part.start, part.end));
      } else {
        const part = take(/[A-Za-z0-9_-]+/y);
        if (part === null) fail("expected a key");
        keyPath.push(part);
      }
      skipSpace();
    } while (take(/\./y));
    return { path: keyPath, prefix: content.slice(start, lastStart) };
  }

  function readList(close, readItem) {
    index += 1;
    for (skipBlank(); content[index] !== close; skipBlank()) {
      readItem();
      skipBlank();
      if (!take(/,/y) && content[index] !== close) fail(`expected "," or "${close}"`);
    }
    index += 1;
  }

  function readValue(valuePath) {
    const start = index;
    if (content[index] === '"' || content[index] === "'") return readString();
    if (content[index] === "[") {
      const items = [];
      readList("]", () => items.push(readValue([...valuePath, null])));
      return { start, end: index, items, value: items.map((item) => item.value) };
    }
    if (content[index] === "{") {
      readList("}", () => readPair(valuePath, true));
      return { start, end: index };
    }
    const literal = take(/\d{4}-\d\d-\d\d[ Tt]\d\d:\d\d[\d:.]*(?:[Zz]|[+-]\d\d:\d\d)?|[\w+.:-]+/y);
    if (literal === null || (/^[+-]?[A-Za-z]/.test(literal) && !/^(?:true|false|[+-]?(?:inf|nan))$/.test(literal))) fail("expected a value");
    return { start, end: index };
  }

  function readPair(base, inline) {
    const key = readKey();
    if (!take(/=/y)) fail('expected "="');
    skipSpace();
    const entry = { path: [...base, ...key.path], prefix: key.prefix, inline };
    entries.push(entry);
    entry.value = readValue(entry.path);
    return entry;
  }

  let table = [];
  for (skipBlank(); index < content.length; skipBlank()) {
    let entry;
    if (content[index] === "[") {
      const isArray = content[index + 1] === "[";
      index += isArray ? 2 : 1;
      // null keeps array-of-tables items apart from plain tables of the same name.
      table = readKey().path;
      if (isArray) table = [...table, null];
      if (!take(isArray ? /\]\]/y : /\]/y)) fail('expected "]"');
      entry = { path: table, header: true, prefix: "" };
      entries.push(entry);
    } else {
      entry = readPair(table, false);
    }
    entry.lineEnd = index;
    skipSpace();
    if (take(/#[^\r\n]*/y) !== null) entry.lineEnd = index;
    if (index < content.length && take(/\r?\n/y) === null) fail("unexpected text after a value");
  }
  return entries;
}

// The wiki-manager server in a Codex config, however it is spelled: a table with
// a plain or quoted name, dotted keys, or an inline table. null when absent.
function codexWikiManagerEntry(content) {
  if (!content.includes("wiki-manager")) return null;
  const owned = scanToml(content).filter(({ path: keyPath }) => keyPath[0] === "mcp_servers" && keyPath[1] === "wiki-manager");
  const keys = new Map();
  for (const entry of owned) {
    if (entry.header || entry.path.length !== 3) continue;
    if (keys.has(entry.path[2])) throw new Error(`wiki-manager defines ${entry.path[2]} twice`);
    keys.set(entry.path[2], entry);
  }
  const header = owned.find((entry) => entry.header && entry.path.length === 2);
  if (!header && keys.size === 0) return null;
  return { header, keys, command: keys.get("command")?.value.value, args: keys.get("args")?.value.value };
}

function setCodexKey(content, key, value) {
  const { header, keys } = codexWikiManagerEntry(content);
  const existing = keys.get(key)?.value;
  const render = (item) => (Array.isArray(item) ? `[${item.map(render).join(", ")}]` : typeof item === "number" ? item.toFixed(1) : JSON.stringify(item));
  const replace = (text, node, item) => `${text.slice(0, node.start)}${render(item)}${text.slice(node.end)}`;
  if (existing) {
    if (isDeepStrictEqual(existing.value, value)) return content;
    if (Array.isArray(value) && existing.items?.length === value.length) {
      return value.reduceRight((text, item, index) => (existing.items[index].value === item ? text : replace(text, existing.items[index], item)), content);
    }
    return replace(content, existing, value);
  }
  const anchor = [...keys.values()].pop() || header;
  const assignment = `${anchor.prefix}${key} = ${render(value)}`;
  if (anchor.inline) return `${content.slice(0, anchor.value.end)}, ${assignment}${content.slice(anchor.value.end)}`;
  const indent = lineIndentAt(content, anchor.lineEnd);
  return `${content.slice(0, anchor.lineEnd)}${endOfLine(content)}${indent}${assignment}${content.slice(anchor.lineEnd)}`;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// Runs the docker CLI found on PATH, never one inside the repository. A missing
// CLI gives the same result shape as spawnSync: no status and an ENOENT error.
function docker(args, options = {}) {
  try {
    dockerCommand ??= resolveDockerCommand({ repositoryRoot: dockerRepositoryRoot });
  } catch (error) {
    return { status: null, stdout: "", stderr: "", error };
  }
  return spawnSync(dockerCommand, args, { encoding: "utf8", stdio: "pipe", windowsHide: true, ...options });
}

function commandOutcome(result) {
  return {
    ok: result.status === 0,
    output: `${result.stdout || ""}${result.stderr || ""}`.trim(),
    error: result.error ? result.error.message : "",
  };
}

function printList(label, items) {
  if (items.length === 0) return;
  console.log(`${label}: ${items.join(", ")}`);
}

function inspectContainerImage(containerName) {
  const result = docker(["inspect", containerName]);
  if (result.status !== 0) return { running: false };

  const [container] = JSON.parse(result.stdout);
  if (!container?.State?.Running) return { running: false };
  const labels = container.Config?.Labels || {};
  const serviceVersion = labels["org.opencontainers.image.version"];
  const indexSchemaVersion =
    labels["io.github.ihorleleka.project-rag-wiki.index-schema-version"];
  const mcpToolContractVersion =
    labels["io.github.ihorleleka.project-rag-wiki.mcp-tool-contract-version"];
  const imageReference = container.Config?.Image || "";
  const imageResult = docker(["image", "inspect", imageReference]);
  let repoDigest = "";
  if (imageResult.status === 0) {
    const [image] = JSON.parse(imageResult.stdout);
    repoDigest = image?.RepoDigests?.[0] || "";
  }

  return {
    running: true,
    imageReference,
    imageId: container.Image || "",
    repoDigest,
    serviceVersion,
    indexSchemaVersion,
    mcpToolContractVersion,
    compatibility: classifyCompatibility({
      serviceVersion,
      indexSchemaVersion,
      mcpToolContractVersion,
    }),
  };
}

function inspectLoopbackBinding(containerName) {
  const result = docker(["inspect", containerName, "--format", "{{json (index (index .NetworkSettings.Ports \"1111/tcp\") 0)}}"]);
  if (result.status !== 0) return { ok: false, detail: "container port metadata unavailable" };
  try {
    const binding = JSON.parse(result.stdout.trim());
    const ok = binding?.HostIp === "127.0.0.1" && Boolean(binding?.HostPort);
    return { ok, detail: ok ? `${binding.HostIp}:${binding.HostPort}` : JSON.stringify(binding), binding };
  } catch (error) {
    return { ok: false, detail: `invalid port metadata: ${error.message}` };
  }
}

async function probeHealth(binding) {
  try {
    const host = { "0.0.0.0": "127.0.0.1", "::": "[::1]", "::1": "[::1]" }[binding.HostIp] || binding.HostIp;
    const response = await fetch(`http://${host}:${binding.HostPort}/health`, {
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    return { ok: response.ok && body.status === "ok", detail: JSON.stringify(body), body };
  } catch (error) {
    return { ok: false, detail: error.message };
  }
}

// The service answers tool calls before its first index pass has finished, and
// then reports nothing found. Resolves once a pass has succeeded and none is running.
async function waitForIndex(containerName) {
  const timeoutMs = Number(process.env.WIKI_KIT_INDEX_TIMEOUT_MS) || 600000;
  const started = Date.now();
  let reported = 0;
  let state = "no answer yet";
  while (Date.now() - started < timeoutMs) {
    const { binding } = inspectLoopbackBinding(containerName);
    if (!binding) throw new Error(`container ${containerName} stopped before its wiki index was ready`);
    const { body, detail } = await probeHealth(binding);
    if (body?.indexing_state === "error") {
      throw new Error(`the wiki index failed: ${body.last_error || "unknown error"}. Run wiki-kit start . and inspect the container's logs`);
    }
    if (body?.status === "ok" && body.service === "ready" && body.indexing_state === "idle" && body.last_success_utc) return;
    state = body ? `${body.indexing_state} ${body.progress_processed}/${body.progress_total}` : detail;
    if (Date.now() - reported >= 5000) {
      reported = Date.now();
      console.error(`wiki-kit: waiting for the wiki index (${state})`);
    }
    await sleep(500);
  }
  throw new Error(
    `the wiki index was not ready after ${Math.round(timeoutMs / 1000)}s (${state}). Run wiki-kit start . to let it finish in the background, then retry`
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The environment of a runner the CLI starts itself. The repository is named in full,
// because the runner would resolve a relative KB_WORKSPACE_ROOT again, from inside it.
// Its replies are read here, where a notice for agents would spoil them.
function runnerEnv(targetRoot) {
  return { ...process.env, KB_WORKSPACE_ROOT: targetRoot, KB_UPDATE_CHECK: "0" };
}

function probeMcpRunner(runnerPath, targetRoot) {
  return new Promise((resolve) => {
    const child = require("child_process").spawn(process.execPath, [runnerPath], {
      cwd: targetRoot,
      env: { ...runnerEnv(targetRoot), KB_ATTACH_ONLY: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.end();
      resolve(result);
    };
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const timer = setTimeout(
      () => finish({ ok: false, detail: `MCP probe timed out. ${stderr.trim()}`.trim() }),
      30000
    );

    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      while (stdout.includes("\n")) {
        const newline = stdout.indexOf("\n");
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (!message.result?.serverInfo) {
            finish({ ok: false, detail: `initialize failed: ${line}` });
            continue;
          }
          send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (message.id === 2) {
          const names = (message.result?.tools || []).map((tool) => tool.name);
          const missing = COMPATIBILITY.requiredTools.filter((name) => !names.includes(name));
          if (missing.length) {
            finish({ ok: false, detail: `expected tools missing (${missing.join(", ")}): ${names.join(", ")}` });
            continue;
          }
          send({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "wiki_tree", arguments: { max_depth: 0 } },
          });
        } else if (message.id === 3) {
          if (message.error || message.result?.isError) {
            finish({ ok: false, detail: `wiki_tree failed: ${line}` });
          } else {
            finish({ ok: true, detail: "initialize, tools/list, and read-only wiki_tree succeeded" });
          }
        }
      }
    });
    child.on("error", (error) => finish({ ok: false, detail: error.message }));
    child.on("exit", (code) => {
      if (!finished) finish({ ok: false, detail: `MCP runner exited with ${code}. ${stderr.trim()}`.trim() });
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "wiki-kit-doctor", version: "1.0.0" },
      },
    });
  });
}

function printUsage() {
  console.log(`Usage:
  wiki-kit install [target] [--skip-root] [--skip-docker] [--allow-downgrade]
  wiki-kit update [target] [--skip-root] [--skip-docker] [--allow-downgrade]
  wiki-kit update --unattended       (update KB_WORKSPACE_ROOT, never writing outside it)
  wiki-kit dismiss-update <target> <version>   (stop offering that version there)
  wiki-kit mcp                       (MCP server on stdio; what agent configs launch)
  wiki-kit status [target]
  wiki-kit doctor [target] [--live]
  wiki-kit start [target] [--keep-warm]
  wiki-kit stop [target]
  wiki-kit restart [target] [--keep-warm]
  wiki-kit pull [target]
  wiki-kit schema-report [target] [--json]
  wiki-kit search [target] "<query>" [--top-k <n>] [--depth abstract|packet]
                  [--path-prefix <dir>] [--include-inactive] [--json]
  wiki-kit --version

install and update add the wiki skill, register the wiki-manager MCP server in
.mcp.json and .vscode/mcp.json (and refresh existing Codex and opencode entries),
set MCP_TIMEOUT for Claude Code, and remove files older versions delivered.
With APM, \`apm install ihorleleka/Local-Rag-Wiki\` delivers the skill and MCP
entries for every supported client instead; update then runs APM to change them.
Both stop if a client config names a newer version; --allow-downgrade goes back to
this one anyway, except with APM.

schema-report and search use the same wiki-manager service as the MCP tools, so
they work when an agent session has no wiki_* tools. They wait for the index, and
use a temporary container if none is running.

Examples:
  npx -y @ihorleleka/wiki-kit install .
  npx -y @ihorleleka/wiki-kit status .
  npx -y @ihorleleka/wiki-kit doctor . --live
  npx -y @ihorleleka/wiki-kit start .
  npx -y @ihorleleka/wiki-kit search . "how is auth handled"`);
}

function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const options = {
    command,
    target: ".",
    skipRoot: false,
    skipDocker: process.env.WIKI_KIT_SKIP_DOCKER === "1",
    live: false,
    json: false,
    includeInactive: false,
    keepWarm: false,
  };
  const positionals = [];

  if (command === "--help" || command === "-h") {
    options.command = "help";
    return options;
  }
  if (command === "--version") {
    options.command = "version";
    return options;
  }

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--force") {
      // Accepted for old update wrappers; files are always refreshed now.
    } else if (arg === "--agents-dir") {
      // Accepted and ignored: nothing is installed into an agents directory anymore.
      if (!args.shift()) throw new Error("--agents-dir requires a value");
    } else if (arg === "--unattended") {
      options.unattended = true;
    } else if (arg === "--allow-downgrade") {
      options.allowDowngrade = true;
    } else if (arg === "--live") {
      options.live = true;
    } else if (arg === "--skip-root") {
      options.skipRoot = true;
    } else if (arg === "--skip-docker") {
      options.skipDocker = true;
    } else if (arg === "--keep-warm") {
      options.keepWarm = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--include-inactive") {
      options.includeInactive = true;
    } else if (arg === "--top-k" || arg === "--depth" || arg === "--path-prefix") {
      const value = args.shift();
      if (!value) throw new Error(`${arg} requires a value`);
      if (arg === "--top-k") {
        options.topK = Number(value);
        if (!Number.isInteger(options.topK) || options.topK < 1) {
          throw new Error("--top-k must be a positive integer");
        }
      } else if (arg === "--depth") {
        if (!["abstract", "packet"].includes(value)) throw new Error("--depth must be abstract or packet");
        options.depth = value;
      } else {
        options.pathPrefix = value;
      }
    } else if (arg === "--help" || arg === "-h") {
      options.command = "help";
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (options.allowDowngrade && options.command !== "help") {
    if (!["install", "update"].includes(options.command)) throw new Error("--allow-downgrade is only for install and update");
    if (options.unattended) throw new Error("--allow-downgrade cannot be combined with --unattended");
  }
  if (options.unattended && options.command !== "help") {
    if (options.command !== "update") throw new Error("--unattended is only for update");
    // npx is a .cmd file on Windows, where a path on its command line could be misread.
    const root = process.env.KB_WORKSPACE_ROOT;
    if (positionals.length > 0 || !root) throw new Error("--unattended takes its target from KB_WORKSPACE_ROOT");
    options.target = root;
  } else if (options.command === "dismiss-update") {
    const [target, version] = positionals;
    if (positionals.length !== 2 || compareVersions(version, version) !== 0) {
      throw new Error("dismiss-update takes a target and a version: wiki-kit dismiss-update . <version>");
    }
    Object.assign(options, { target, version });
  } else if (options.command === "search") {
    // Both are required so `search .` is never mistaken for the query ".".
    if (positionals.length !== 2) throw new Error('search takes a target and a query: wiki-kit search . "<query>"');
    [options.target, options.query] = positionals;
  } else {
    if (positionals.length > 1) throw new Error(`${command} takes one target, got: ${positionals.join(" ")}`);
    if (positionals.length === 1) [options.target] = positionals;
  }

  return options;
}

// The one MCP definition every client config points at. The runner ships in the
// npm package, so nothing but this entry lands in the repository.
function wikiManagerEntry() {
  const { name, version } = readPackageMetadata();
  return { command: "npx", args: ["-y", `${name}@${version}`, "mcp"] };
}

// Existing entries keep every key the user set (env, enabled, timeouts, approvals);
// only the launcher is ours. An entry with a url is a different server setup and
// stays untouched; doctor reports it.
function mergeServerEntry(content, propertyPath, launch, newEntry, missing = {}) {
  const entry = propertyPath.reduce((node, key) => node?.[key], parseJsonc(content).value);
  if (entry === undefined) return setJsoncPath(content, propertyPath, newEntry);
  if (entry?.url && !entry.command) return content;
  let updated = content;
  for (const [key, value] of Object.entries(launch)) updated = setJsoncPath(updated, [...propertyPath, key], value);
  for (const [key, value] of Object.entries(missing)) {
    if (!Object.hasOwn(entry, key)) updated = setJsoncPath(updated, [...propertyPath, key], value);
  }
  return updated;
}

function mergeMcpJson(content) {
  return mergeServerEntry(content, ["mcpServers", "wiki-manager"], wikiManagerEntry(), wikiManagerEntry());
}

function mergeVscodeMcp(content) {
  const workspace = { type: "stdio", cwd: "${workspaceFolder}" };
  return mergeServerEntry(content, ["servers", "wiki-manager"], wikiManagerEntry(), { type: "stdio", ...wikiManagerEntry(), cwd: workspace.cwd }, workspace);
}

function opencodeEntry() {
  const { command, args } = wikiManagerEntry();
  return { type: "local", command: [command, ...args], timeout: 150000 };
}

// opencode 2 nests servers under mcp.servers and has another timeout format.
function opencodeServersPath(config) {
  return isPlainObject(config.mcp?.servers) ? ["mcp", "servers"] : ["mcp"];
}

function mergeOpencode(content) {
  const config = parseJsonc(content).value;
  const servers = opencodeServersPath(config);
  const existing = servers.reduce((node, key) => node?.[key], config)?.["wiki-manager"];
  if (!existing) return content;
  const { command, timeout } = opencodeEntry();
  const updated = mergeServerEntry(content, [...servers, "wiki-manager"], { command }, null, servers.length === 1 ? { timeout } : {});
  // The versions that launched a copied runner also listed AGENTS.md, which
  // opencode loads natively. Once migrated, the list is the user's alone.
  const instructions = parseJsonc(updated).properties.get("instructions")?.value;
  if (!JSON.stringify(existing).includes("run-wiki-manager") || !(instructions?.items?.length > 1)) return updated;
  const index = instructions.value.indexOf("AGENTS.md");
  return index === -1 ? updated : removeJsoncItem(updated, instructions, index);
}

const CODEX_TIMEOUTS = { startup_timeout_sec: 150, tool_timeout_sec: 120 };

function mergeCodexToml(content) {
  const entry = codexWikiManagerEntry(content);
  if (!entry || (entry.keys.has("url") && !entry.keys.has("command"))) return content;
  const { command, args } = wikiManagerEntry();
  let updated = setCodexKey(setCodexKey(content, "command", command), "args", args);
  for (const [key, value] of Object.entries(CODEX_TIMEOUTS)) {
    if (!entry.keys.has(key) && !entry.keys.has(key.replace(/_sec$/, "_ms"))) updated = setCodexKey(updated, key, value);
  }
  return updated;
}

// Claude Code gives an MCP server 30 s to start unless MCP_TIMEOUT says otherwise.
// Merge only the missing key: a value the user chose (even a smaller one) stays theirs.
function mergeClaudeSettings(content) {
  return setMissing(content, ["env"], CLAUDE_MANAGED_ENV);
}

function mergeVscodeSettings(content) {
  return setMissing(content, [], VSCODE_MANAGED_SETTINGS);
}

function setMissing(content, parentPath, values) {
  const parent = parentPath.reduce((node, key) => node?.[key], parseJsonc(content).value);
  let updated = content;
  for (const [key, value] of Object.entries(values)) {
    if (!isPlainObject(parent) || !Object.hasOwn(parent, key)) updated = setJsoncPath(updated, [...parentPath, key], value);
  }
  return updated;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Codex and opencode entries are refreshed only where they already exist; APM
// (or the user) creates them.
const CONFIG_EDITS = [
  { file: ".mcp.json", edit: mergeMcpJson },
  { file: ".vscode/mcp.json", edit: mergeVscodeMcp },
  { file: "opencode.jsonc", edit: mergeOpencode, optional: true },
  { file: "opencode.json", edit: mergeOpencode, optional: true },
  { file: ".codex/config.toml", edit: mergeCodexToml, optional: true },
  { file: ".claude/settings.json", edit: mergeClaudeSettings },
  { file: ".vscode/settings.json", edit: mergeVscodeSettings },
];

function planConfigEdits(targetRoot) {
  return CONFIG_EDITS
    .filter(({ file, optional }) => !optional || fs.existsSync(path.join(targetRoot, file)))
    .map(({ file, edit }) => planConfigEdit(targetRoot, file, edit))
    .filter(Boolean);
}

function codexSnippet() {
  const { command, args } = wikiManagerEntry();
  return [
    "[mcp_servers.wiki-manager]",
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
    ...Object.entries(CODEX_TIMEOUTS).map(([key, value]) => `${key} = ${value.toFixed(1)}`),
  ];
}

// What to add for a client the installer does not configure by itself.
function setupHint(configFile) {
  const lines = configFile === ".codex/config.toml"
    ? ["add this to .codex/config.toml (Codex reads it only in trusted projects):", ...codexSnippet()]
    : [`add this to ${configFile}:`, JSON.stringify({ mcp: { "wiki-manager": opencodeEntry() } })];
  return lines.join("\n    ");
}

function printSetupNotes(targetRoot) {
  const configured = (file) => ["current", "changed"].includes(validateMcpConfig(targetRoot, file).state);
  const notes = [];
  if (!configured(".codex/config.toml")) notes.push(`Codex: ${setupHint(".codex/config.toml")}`);
  if (!configured("opencode.json") && !configured("opencode.jsonc")) {
    notes.push(`OpenCode: ${setupHint(fs.existsSync(path.join(targetRoot, "opencode.jsonc")) ? "opencode.jsonc" : "opencode.json")}`);
  }
  if (notes.length > 0) console.log(`Not configured by wiki-kit; needed only if you use these clients:\n  ${notes.join("\n  ")}`);
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
}

// For an update nobody asked for: a link in the repository must not steer it elsewhere.
function assertStaysInside(targetRoot, changes) {
  const realRoot = realPath(targetRoot);
  for (const { name, file, remove } of changes) {
    naming(name, () => {
      // Removing changes the folder the file is in, wherever its own link leads.
      for (const place of [writeTarget(file), ...(remove ? [writeTarget(path.dirname(file))] : [])]) {
        if (!isInside(realRoot, place)) throw new Error(`the link to ${place} is outside the repository, where --unattended does not write`);
      }
    });
  }
}

// For an update nobody asked for: a skill file that somebody edited has to stay.
function assertReleasedSkills(changes) {
  const { name: kit, version } = readPackageMetadata();
  for (const { name, from } of changes) {
    const file = name.match(/\/skills\/wiki\/(.+)$/)?.[1];
    if (file && from && !RELEASED_SKILL_FILES[file].includes(hashSkillFile(from))) {
      throw new Error(`${name} differs from every released version, and --unattended does not replace an edited file; nothing was changed. To replace it, run npx -y ${kit}@${version} update .`);
    }
  }
}

// The skill files that differ from the packaged ones. A user's own skill in the same
// place, and a folder shared through a link, stop the install instead.
function planSkills(targetRoot) {
  const realRoot = realPath(targetRoot);
  return SKILL_COPIES.flatMap(({ dir, files }) => files.map((relativePath) => {
    const name = `${dir}/${relativePath}`;
    const file = path.join(targetRoot, dir, relativePath);
    return naming(name, () => {
      const place = writeTarget(file);
      if (!isInside(realRoot, place)) {
        throw new Error(`the link to ${place} is outside the repository, where wiki-kit does not write; remove the link, then run this again`);
      }
      const content = fs.readFileSync(path.join(SKILLS_SOURCE, "wiki", relativePath));
      const existing = fs.existsSync(file) ? fs.readFileSync(file) : null;
      if (existing?.equals(content)) return null;
      const text = existing?.toString("utf8") ?? "";
      if (text.trim() && !isShipped(relativePath, text)) {
        throw new Error(
          `this is not the wiki-kit skill, so it was left alone. wiki-kit needs ${dir}/ for its own skill: ` +
            "rename your skill's folder (and the `name` in its SKILL.md), or delete the file, then run this again"
        );
      }
      return { name, file, from: existing, content, replaceReadOnly: true };
    });
  })).filter(Boolean);
}

// Earlier versions copied the runner, contract, manifest, update wrappers and an
// install marker into .agents/ (or a custom directory), a forked MCP client into
// .dsh/, and a managed block into .gitattributes. `found` lists the files whose
// content shows that they are theirs, `kept` those that only have such a name.
// Ordinary names are looked at only in a repository that shows an old install.
function findLegacyPayload(targetRoot) {
  const found = [];
  const kept = [];
  const bytes = {};
  const realRoot = realPath(targetRoot);
  const add = (relativePath, isOurs) => {
    bytes[relativePath] = quietly(() => fs.readFileSync(path.join(targetRoot, relativePath)));
    if (bytes[relativePath] === null) return;
    const text = bytes[relativePath].toString("utf8");
    const inside = isInside(realRoot, realPath(path.join(targetRoot, relativePath)));
    (inside && isOurs(text) ? found : kept).push(relativePath);
  };
  const shipped = (name) => (text) => isShipped(name, text);
  const json = (test) => (text) => {
    try { return Boolean(test(JSON.parse(text))); } catch { return false; }
  };
  const moduleType = (type) => json((value) => isDeepStrictEqual(value, { private: true, type }));
  const marked = fs.readdirSync(targetRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(targetRoot, entry.name, LEGACY_MARKER_FILE)))
    .map((entry) => entry.name);
  const dirs = [...new Set([".agents", ...marked])];

  add(".dsh/.dsh-mcp-client.js", shipped(".dsh/.dsh-mcp-client.js"));
  for (const dir of dirs) {
    add(`${dir}/${LEGACY_MARKER_FILE}`, json((value) => value.packageName === readPackageMetadata().name));
    for (const file of [
      "run-wiki-manager.mcp.js", "wiki-manager-contract.js", "wiki-manager-manifest.js",
      "update-wiki-kit.cmd", "update-wiki-kit.sh",
    ]) add(`${dir}/${file}`, shipped(file));
  }
  if (found.length === 0) return { found, kept, bytes };

  for (const dir of dirs) {
    // A package.json has nothing of its own to know it by, only its company.
    const isOurs = found.some((file) => file.startsWith(`${dir}/`));
    add(`${dir}/integrations/local-rag-wiki.integration.json`, json((value) => value.id === "local-rag-wiki" && value.version === "0.1.0"));
    add(`${dir}/plugins/marketplace.json`, json((value) => value.name === "local-rag-wiki" && value.plugins.length === 1 && value.plugins[0].name.startsWith("wiki-kit")));
    add(`${dir}/package.json`, (text) => isOurs && moduleType("commonjs")(text));
    add(`${dir}/README.md`, shipped("README.md"));
    if (!marked.includes(dir)) continue;
    // No released version contains these skills, and each one deleted them on every
    // run, so what is there now came later.
    kept.push(...LEGACY_SKILL_DIRS.map((name) => `${dir}/skills/${name}`).filter((skill) => fs.existsSync(path.join(targetRoot, skill))));
    // A custom directory only existed for the kit: its managed skill copy goes too.
    if (dir !== ".agents") for (const file of SKILL_COPIES[0].files) add(`${dir}/skills/wiki/${file}`, shipped(file));
  }
  add(".dsh/README.md", shipped(".dsh/README.md"));
  add(".dsh/package.json", (text) => found.includes(".dsh/.dsh-mcp-client.js") && moduleType("module")(text));
  add(".dsh/mcp.servers.yml", (text) => /^servers:\s*\r?\n\s+wiki-manager:/m.test(text) && text.includes("run-wiki-manager") && !/^ {2}(?!wiki-manager)[^\s#]/m.test(text));
  return { found, kept, bytes };
}

// Drops the folders that removing these files emptied; anything the user added keeps them.
function removeEmptiedFolders(targetRoot, files) {
  for (const relativePath of files) {
    for (let dir = path.posix.dirname(relativePath); dir !== "."; dir = path.posix.dirname(dir)) {
      try { fs.rmdirSync(path.join(targetRoot, dir)); } catch { break; }
    }
  }
}

function readLegacyImage(targetRoot) {
  for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const marker = readJsonSafe(path.join(targetRoot, entry.name, LEGACY_MARKER_FILE));
    if (marker?.defaultImage) return marker.defaultImage;
  }
  return null;
}

function runInstall(options) {
  const targetRoot = resolveTarget(options);
  if (isLockUnreadable(targetRoot)) {
    throw new Error(`${LOCK_FILE} cannot be read, so it is not known whether APM installed the wiki here; nothing was changed. Repair that file, for example by finishing the merge, or remove it and run \`apm install\`; then run this again`);
  }
  const apm = findApmInstall(targetRoot);
  if (apm) return updateThroughApm(targetRoot, apm, options);
  if (!options.allowDowngrade) assertNoNewerEntry(targetRoot, options);
  const previousImage = readLegacyImage(targetRoot);
  const verb = options.command === "install" ? "Installed" : "Updated";
  const skills = `${verb} wiki skill in ${SKILL_COPIES.map(({ dir }) => dir).join(", ")}`;
  // Everything is read and checked first: a problem stops the install before any change.
  const changes = planSkills(targetRoot);
  let pulled = false;
  const apply = () => {
    if (options.unattended) {
      assertStaysInside(targetRoot, changes);
      assertReleasedSkills(changes);
      applyChanges(changes, { checkOnly: true });
      pulled = pullBeforeChanges(options);
    }
    removeAbandonedFiles(targetRoot, { stayInside: options.unattended });
    applyChanges(changes);
  };
  if (options.skipRoot) {
    apply();
    console.log(skills);
    console.log("Skipped MCP configuration (--skip-root).");
  } else {
    const retired = RETIRED_POLICY_FILES.map((name) => planRetiredText(targetRoot, name, stripManagedPolicy)).filter(Boolean);
    const attributes = planRetiredText(targetRoot, ".gitattributes", (text) => cutManagedBlocks(text, GITATTRIBUTES_BEGIN, GITATTRIBUTES_END));
    const { found, kept, bytes } = findLegacyPayload(targetRoot);
    changes.push(...planConfigEdits(targetRoot), ...retired);
    if (options.unattended) assertOnlyPlainEntries(targetRoot);
    if (attributes) changes.push(attributes);
    changes.push(...found.map((name) => ({ name, file: path.join(targetRoot, name), from: bytes[name], remove: true, replaceReadOnly: true })));
    apply();
    removeEmptiedFolders(targetRoot, found);
    console.log(skills);
    const configured = CONFIG_EDITS.filter(({ file, optional }) => !optional || validateMcpConfig(targetRoot, file).state === "current");
    console.log(`Configured: ${configured.map(({ file }) => file).join(", ")}`);
    const { changed } = checkMcpReferences(targetRoot);
    if (changed.length > 0) console.warn(`wiki-kit: left as they are, check them by hand: ${changed.join("; ")}`);
    if (retired.length > 0) {
      console.log(`Removed retired root assets: ${retired.map(({ name, remove }) => `${name} (${remove ? "deleted" : "managed section removed"})`).join(", ")}`);
    }
    const legacy = [...found, ...(attributes ? [".gitattributes (managed block)"] : [])];
    if (legacy.length > 0) console.log(`Removed files delivered by older versions: ${legacy.join(", ")}`);
    if (kept.length > 0) console.log(`Kept, not recognised as wiki-kit files: ${kept.join(", ")}`);
    printSetupNotes(targetRoot);
  }
  provisionContainer(targetRoot, previousImage, { ...options, pulled });
}

// An update offered days ago, or an old kit run by hand, must not undo a later update.
// A config that cannot be read is not judged here: where it matters, planning stops on it.
function assertNoNewerEntry(targetRoot, { unattended }) {
  const { name, version: own } = readPackageMetadata();
  const goBack = unattended ? "" : `. To go back to ${own} on purpose, add --allow-downgrade`;
  for (const file of MCP_CONFIG_FILES) {
    const { version } = validateMcpConfig(targetRoot, file);
    if (compareVersions(version, own) !== 1) continue;
    throw new Error(`${file} names wiki-kit ${version}, which is newer than this one (${own}); nothing was changed. If the repository was updated in the meantime, only a new agent session is needed. To bring every file to ${version}, run \`npx -y ${name}@${version} update .\`${goBack}`);
  }
}

// Update replaces whatever a wiki-manager entry holds. When nobody asked for it,
// somebody's own way to start the wiki has to stay.
function assertOnlyPlainEntries(targetRoot) {
  for (const { file, version } of configuredVersions(targetRoot, MCP_CONFIG_FILES)) {
    if (!version) throw new Error(`the wiki-manager entry in ${file} names no exact version of wiki-kit, and --unattended does not replace it; nothing was changed`);
  }
}

// The client configs that have a wiki-manager entry, with the exact kit version each
// names, or null when it names none.
function configuredVersions(targetRoot, files = [...MCP_CONFIG_FILES, ...APM_ONLY_MCP_CONFIGS]) {
  return files.flatMap((file) => {
    const { state, detail, version } = validateMcpConfig(targetRoot, file);
    if (state === "invalid") throw new Error(`${file}: ${detail}`);
    return state === "missing" || state === "absent" ? [] : [{ file, version }];
  });
}

// The last step in an APM repository that is up to date: names the client configs that
// need a hand, then replaces the container.
function finishApmUpdate(targetRoot, configs, version, options) {
  const { name, version: ownVersion } = readPackageMetadata();
  for (const config of configs.filter((entry) => compareVersions(entry.version, version) === -1)) {
    console.warn(`wiki-kit: ${config.file} still names wiki-kit ${config.version}, and APM did not change it. If you use that client, change the version there to ${version}; otherwise remove its wiki-manager entry.`);
  }
  if (configs.length === 0) {
    console.log(`No client config that wiki-kit knows has a wiki-manager entry. Check by hand that your client's config names ${name}@${version}.`);
  }
  if (version !== ownVersion) {
    console.log(`That is newer than this wiki-kit (${ownVersion}). To replace the container, run npx -y ${name}@${version} restart .`);
    return;
  }
  provisionContainer(targetRoot, null, options);
}

// APM fails on files that something else changed, so in its repositories the kit writes
// nothing itself. APM can also report success without a new version: its lock shows what
// it set up, for clients the kit does not know too, and the configs confirm it.
async function updateThroughApm(targetRoot, { pinned, via, bundleFile }, options) {
  const { name, version } = readPackageMetadata();
  const command = (kitVersion) => `npx -y ${name}@${kitVersion} update .`;
  if (options.command === "install") {
    throw new Error(`APM installed the wiki here (see apm.lock.yaml); nothing was changed. To update it, run ${command(version)}`);
  }
  if (options.unattended) {
    throw new Error(`APM installed the wiki here (see apm.lock.yaml), and --unattended does not run APM; nothing was changed. To update it, run ${command(version)}`);
  }
  if (options.skipRoot) {
    throw new Error("APM installed the wiki here (see apm.lock.yaml) and updates the skill and the MCP entries together; nothing was changed. Run this again without --skip-root");
  }

  if (options.allowDowngrade) {
    const place = via ? `update the APM package ${via}, which decides the version, to one that uses the older version`
      : bundleFile ? `set the older version in ${bundleFile}, then run \`agent-bundler apply\` in that folder`
        : "set the older version in apm.yml, then run `apm install`";
    throw new Error(`APM installed the wiki here (see apm.lock.yaml), so --allow-downgrade has no effect; nothing was changed. To go back, ${place}`);
  }

  const isBehind = (entry) => compareVersions(entry.version, version) === -1;
  const allBehind = (configs) => configs.length > 0 && configs.every(isBehind);
  const before = configuredVersions(targetRoot);
  const locked = lockedServer(targetRoot)?.version;
  const newer = [{ file: "apm.yml", version: pinnedVersion(targetRoot) }, { file: LOCK_FILE, version: locked }, ...before].find((entry) => compareVersions(entry.version, version) === 1);
  if (newer) {
    throw new Error(`${newer.file} names wiki-kit ${newer.version}, which is newer than this one (${version}); nothing was changed. Use ${command(newer.version)}`);
  }
  if (locked === version && !allBehind(before)) {
    console.log(`APM already installed wiki-kit ${version} here; it has nothing to update.`);
    finishApmUpdate(targetRoot, before, version, options);
    return;
  }
  if (via) {
    throw new Error(`the APM package ${via} brings the wiki into this repository and decides its version; nothing was changed. Update that package to one that uses wiki-kit ${version}`);
  }
  if (bundleFile) {
    throw new Error(`${bundleFile} sets the version of the wiki; nothing was changed. Change it there to ${APM_PACKAGE}#${version}, then run \`agent-bundler apply\` in that folder`);
  }

  console.log(`APM installed the wiki here; updating it to ${version} through APM.`);
  const { code, timedOut } = await runApm({
    root: targetRoot,
    args: pinned ? ["install", `${APM_PACKAGE}#${version}`] : ["update", APM_PACKAGE, "--yes"],
  });
  const failed = (reason) => new Error(`the wiki was not updated: ${reason}. APM may have changed files; check them with git status`);
  if (timedOut) throw failed("APM took longer than 10 minutes and was stopped");
  if (code !== 0) throw failed(code === null ? "APM was interrupted" : `APM ended with exit code ${code}`);

  if (isLockUnreadable(targetRoot)) throw failed(`${LOCK_FILE} cannot be read`);
  const server = lockedServer(targetRoot);
  if (!server) {
    throw failed("APM did not set up the wiki-manager server. Run `apm approve`, then `apm install`, then this again");
  }
  if (!server.version) throw failed(`${LOCK_FILE} names no exact version of wiki-kit`);
  const after = naming("after the update through APM", () => configuredVersions(targetRoot));
  const old = [{ file: LOCK_FILE, version: server.version }].filter(isBehind);
  if (allBehind(after)) old.push(...after);
  if (old.length > 0) {
    throw failed(`APM reported success, but ${old.map((entry) => `${entry.file} still names ${entry.version}`).join(", ")}`);
  }
  console.log(`Updated the wiki to ${server.version} through APM.`);
  finishApmUpdate(targetRoot, after, server.version, options);
}

function resolveTarget(options) {
  const targetRoot = path.resolve(process.cwd(), options.target);
  if (!fs.existsSync(targetRoot) || !fs.statSync(targetRoot).isDirectory()) {
    throw new Error(`Target directory does not exist: ${targetRoot}`);
  }
  const holdsGit = (dir) => fs.existsSync(path.join(dir, ".git"));
  if (!holdsGit(targetRoot)) {
    let parent = path.dirname(targetRoot);
    while (!holdsGit(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
    if (holdsGit(parent)) {
      console.error(`wiki-kit: note: ${targetRoot} is inside the repository ${parent}; the wiki normally belongs to the repository root.`);
    }
  }
  return targetRoot;
}

function runDismissUpdate(options) {
  const targetRoot = resolveTarget(options);
  if (!dismissUpdate({ key: repositoryKey(targetRoot), version: options.version })) {
    throw new Error("could not save the answer; check that the state folder (~/.wiki-kit, or KB_STATE_DIR) can be written");
  }
  console.log(`Wiki kit ${options.version} will not be offered again for ${targetRoot}`);
}

function getInstallState(options) {
  return { targetRoot: resolveTarget(options) };
}

// Runs the packaged MCP runner on stdio. Agent configs launch this command, and
// the repository is the working directory the client started it in.
function runMcpServer() {
  const child = spawn(process.execPath, [RUNNER_PATH], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", (error) => {
    process.stderr.write(`Failed to start the wiki MCP runner: ${error.message}\n`);
    process.exitCode = 1;
  });
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
}

// MCP configs that may hold a wiki-manager entry. The first two are written by
// install; the rest are refreshed or validated only when they already exist.
const MCP_CONFIG_FILES = [".mcp.json", ".vscode/mcp.json", "opencode.jsonc", "opencode.json", ".codex/config.toml"];
// Clients that only APM sets up; looked at only where APM installed the wiki.
const APM_ONLY_MCP_CONFIGS = [".cursor/mcp.json", ".gemini/settings.json"];
const REQUIRED_MCP_CONFIGS = [".mcp.json", ".vscode/mcp.json"];
const MISSING_ENTRY = "wiki-manager entry is missing";

function validateLaunch(command, args) {
  const expected = wikiManagerEntry();
  const spec = expected.args[1];
  if (command !== expected.command || !Array.isArray(args) || args[0] !== "-y" || args[2] !== "mcp" || args.length !== 3) {
    return { state: "changed", detail: `wiki-manager must launch \`${expected.command} ${expected.args.join(" ")}\`` };
  }
  if (args[1] !== spec) {
    return { state: "changed", detail: `wiki-manager is pinned to ${args[1]}; expected ${spec}` };
  }
  return { state: "current", detail: "" };
}

function validateMcpConfig(targetRoot, configFile) {
  const configPath = path.join(targetRoot, configFile);
  if (!fs.existsSync(configPath)) return { state: "missing", detail: "file missing", additions: 0 };
  try {
    let entry;
    let additions = 0;
    if (configFile === ".codex/config.toml") {
      const { text } = readConfigText(configPath);
      entry = codexWikiManagerEntry(text);
      const servers = new Set(entry ? scanToml(text).filter(({ path: keyPath }) => keyPath[0] === "mcp_servers").map(({ path: keyPath }) => keyPath[1]) : []);
      additions = [...servers].filter((name) => name && name !== "wiki-manager").length;
    } else {
      const config = readJsonConfig(configPath);
      let servers;
      if (configFile === ".vscode/mcp.json") servers = config.servers;
      else if (configFile.startsWith("opencode")) servers = opencodeServersPath(config).reduce((node, key) => node?.[key], config);
      else servers = config.mcpServers;
      if (servers !== undefined && !isPlainObject(servers)) {
        return { state: "invalid", detail: "the server collection is not an object", additions: 0 };
      }
      entry = servers?.["wiki-manager"];
      additions = Object.keys(servers || {}).filter((name) => name !== "wiki-manager").length;
    }
    if (!entry) return { state: "absent", detail: MISSING_ENTRY, additions };
    if (typeof entry !== "object" || Array.isArray(entry)) {
      return { state: "invalid", detail: "wiki-manager entry is malformed", additions };
    }
    const opencode = configFile.startsWith("opencode");
    const command = opencode ? entry.command?.[0] : entry.command;
    const args = opencode ? entry.command?.slice(1) : entry.args;
    const launch = validateLaunch(command, args);
    const prefix = `${readPackageMetadata().name}@`;
    const pin = Array.isArray(args) ? args.find((arg) => typeof arg === "string" && arg.startsWith(prefix))?.slice(prefix.length) : null;
    const version = compareVersions(pin, pin) === 0 ? pin : null;
    if (launch.state === "current" && configFile === ".vscode/mcp.json" && !entry.cwd) {
      return { state: "changed", detail: "VS Code wiki-manager entry must set cwd to ${workspaceFolder}", additions, version };
    }
    return { ...launch, additions, version };
  } catch (error) {
    return { state: "invalid", detail: `unreadable or invalid: ${error.message}`, additions: 0 };
  }
}

function checkMcpReferences(targetRoot) {
  const result = { ok: [], changed: [], missing: [], absent: [], invalid: [], additions: [] };
  for (const configFile of MCP_CONFIG_FILES) {
    const validation = validateMcpConfig(targetRoot, configFile);
    if (validation.state === "missing" && !REQUIRED_MCP_CONFIGS.includes(configFile)) continue;
    if (validation.state === "current") result.ok.push(configFile);
    if (validation.state === "changed") result.changed.push(`${configFile}: ${validation.detail}`);
    if (validation.state === "missing") result.missing.push(configFile);
    if (validation.state === "absent") result.absent.push(configFile);
    if (validation.state === "invalid") result.invalid.push(`${configFile}: ${validation.detail}`);
    if (validation.additions > 0) result.additions.push(`${configFile}: ${validation.additions}`);
  }
  return result;
}

function skillState(targetRoot) {
  return SKILL_COPIES.map(({ dir }) => ({ dir, present: fs.existsSync(path.join(targetRoot, dir, "SKILL.md")) }));
}

function runStatus(options) {
  const { targetRoot } = getInstallState(options);
  const metadata = readPackageMetadata();
  const mcpRefs = checkMcpReferences(targetRoot);
  const legacy = findLegacyPayload(targetRoot).found;
  const wikiPath = path.join(targetRoot, "wiki");
  const configuredImage = process.env.KB_IMAGE || DEFAULT_IMAGE;
  const containerName = deriveResourceNames(targetRoot, process.env).containerName;
  const imageState = inspectContainerImage(containerName);

  console.log(`Wiki-Kit status for ${targetRoot}`);
  console.log(`Package: ${metadata.name}@${metadata.version}`);
  for (const skill of skillState(targetRoot)) {
    console.log(`Wiki skill (${skill.dir}): ${skill.present ? "present" : "missing"}`);
  }
  console.log(`Wiki directory: ${fs.existsSync(wikiPath) ? "present" : "missing (created when the container first starts)"}`);
  console.log(`Older-version files: ${legacy.length === 0 ? "none" : `${legacy.join(", ")} (run wiki-kit update .)`}`);
  console.log(`Configured image: ${configuredImage}`);
  console.log(`Image configuration: ${process.env.KB_IMAGE ? "override" : "current"}`);
  console.log(`Container: ${containerName} (${imageState.running ? "running" : "not running"})`);
  if (imageState.running) {
    console.log(`Running image: ${imageState.imageReference || "unknown"}`);
    console.log(`Running image ID: ${imageState.imageId || "unknown"}`);
    console.log(`Running image digest: ${imageState.repoDigest || "unknown"}`);
    console.log(`Service version: ${imageState.serviceVersion || "unknown"}`);
    console.log(`Index schema version: ${imageState.indexSchemaVersion ?? "unknown"}`);
    console.log(`MCP tool contract version: ${imageState.mcpToolContractVersion ?? "unknown"}`);
    console.log(`Compatibility: ${imageState.compatibility}`);
    if (imageState.compatibility === "outdated") {
      console.log("Compatibility action: run wiki-kit pull . then wiki-kit restart .");
    } else if (imageState.compatibility === "incompatible") {
      console.log("Compatibility action: update the wiki-kit or remove the KB_IMAGE override");
    }
  } else {
    console.log("Compatibility: not running");
  }
  console.log(
    `MCP configs: ${mcpRefs.ok.length} current, ${mcpRefs.changed.length} changed, ` +
      `${mcpRefs.missing.length} missing, ${mcpRefs.invalid.length} invalid`
  );
  printList("Changed MCP configs", mcpRefs.changed);
  printList("Missing MCP configs", mcpRefs.missing);
  printList("MCP configs without a wiki-manager entry", mcpRefs.absent);
  printList("Invalid MCP configs", mcpRefs.invalid);
  printList("MCP configs with unrelated user servers", mcpRefs.additions);
}

async function runDoctor(options) {
  const { targetRoot } = getInstallState(options);
  const checks = [];
  const addCheck = (ok, label, detail = "", recovery = "") =>
    checks.push({ ok, label, detail, recovery });
  const mcpRefs = checkMcpReferences(targetRoot);
  // One configured client is a complete setup (APM can target just one), so a
  // missing .mcp.json entry is a failure only when no other client has one.
  const claudeMissing = [...mcpRefs.missing, ...mcpRefs.absent].includes(".mcp.json");
  const problems = [
    ...(claudeMissing && mcpRefs.ok.length === 0 ? [`.mcp.json: ${MISSING_ENTRY}`] : []),
    ...mcpRefs.changed,
    ...mcpRefs.invalid,
  ];
  const legacy = findLegacyPayload(targetRoot).found;
  const nodeCheck = commandOutcome(spawnSync(process.execPath, ["--version"], { encoding: "utf8", windowsHide: true }));
  const dockerOverride = process.env.WIKI_KIT_DOCKER_COMMAND;
  const dockerPrefixArgs = process.env.WIKI_KIT_DOCKER_PREFIX_ARGS
    ? JSON.parse(process.env.WIKI_KIT_DOCKER_PREFIX_ARGS)
    : [];
  const doctorDocker = (args) => commandOutcome(dockerOverride
    ? spawnSync(dockerOverride, [...dockerPrefixArgs, ...args], { encoding: "utf8", windowsHide: true })
    : docker([...dockerPrefixArgs, ...args]));
  const dockerCheck = doctorDocker(["--version"]);

  for (const skill of skillState(targetRoot)) addCheck(skill.present, `wiki skill is present in ${skill.dir}`, "", "run wiki-kit update .");
  addCheck(fs.existsSync(RUNNER_PATH), "packaged MCP runner is present");
  addCheck(legacy.length === 0, "no files from older wiki-kit versions remain", legacy.join(", "), "run wiki-kit update .");
  addCheck(
    problems.length === 0,
    "managed wiki-manager entries are current",
    problems.join("; "),
    "run wiki-kit update . (repair files it cannot read by hand), then start a new agent session"
  );
  addCheck(nodeCheck.ok, "Node.js is available", nodeCheck.output || nodeCheck.error);
  addCheck(dockerCheck.ok, "Docker CLI is available", dockerCheck.output || dockerCheck.error);

  if (options.live) {
    const daemon = doctorDocker(["info", "--format", "{{.ServerVersion}}"]);
    addCheck(daemon.ok, "Docker daemon is reachable", daemon.output || daemon.error, "start Docker Desktop or the Docker daemon, then rerun doctor --live");

    const configuredImage = process.env.KB_IMAGE || DEFAULT_IMAGE;
    const image = daemon.ok ? doctorDocker(["image", "inspect", configuredImage]) : { ok: false, output: "daemon unavailable", error: "" };
    addCheck(image.ok, "configured image is available locally", image.ok ? configuredImage : image.output || image.error, `run wiki-kit pull .`);

    const containerName = deriveResourceNames(targetRoot, process.env).containerName;
    const imageState = daemon.ok ? inspectContainerImage(containerName) : { running: false };
    addCheck(imageState.running, "repository container is running", containerName, "run wiki-kit start .");

    const binding = imageState.running ? inspectLoopbackBinding(containerName) : { ok: false, detail: "container not running" };
    addCheck(binding.ok, "container is bound to loopback", binding.detail, "run wiki-kit restart . after removing unsafe KB_BIND_ADDRESS overrides");

    const compatible = imageState.running && ["current", "outdated"].includes(imageState.compatibility);
    addCheck(
      compatible,
      "service, index schema, and MCP tool contract are compatible",
      imageState.running
        ? `${imageState.serviceVersion || "unknown"} / schema ${imageState.indexSchemaVersion ?? "unknown"} / tools ${imageState.mcpToolContractVersion ?? "unknown"}: ${imageState.compatibility}`
        : "container not running",
      "run wiki-kit pull . then wiki-kit restart ., or update the wiki-kit for the configured image"
    );

    const health = binding.ok ? await probeHealth(binding.binding) : { ok: false, detail: "loopback binding unavailable" };
    addCheck(health.ok, "service health endpoint is ready", health.detail, "inspect docker logs for the repository container, then run wiki-kit restart .");

    const mcp = health.ok
      ? await probeMcpRunner(RUNNER_PATH, targetRoot)
      : { ok: false, detail: "health check failed" };
    addCheck(mcp.ok, "MCP handshake and read-only tool call succeed", mcp.detail, "run wiki-kit restart . and inspect the runner/container logs");
  }

  console.log(`Wiki-Kit doctor for ${targetRoot} (${options.live ? "static + live" : "static"})`);
  for (const check of checks) {
    const prefix = check.ok ? "[ok]" : "[fail]";
    console.log(`${prefix} ${check.label}${check.detail ? ` - ${check.detail}` : ""}`);
    if (!check.ok && check.recovery) console.log(`  recovery: ${check.recovery}`);
  }

  if (mcpRefs.missing.includes(".vscode/mcp.json")) {
    console.log("[info] optional MCP configs missing - .vscode/mcp.json");
  }
  if (claudeMissing && mcpRefs.ok.length > 0) {
    console.log("[info] .mcp.json has no wiki-manager entry; Claude Code, Copilot CLI and DSH will not see the wiki tools. To add it, run wiki-kit update .");
  }
  if (mcpRefs.absent.includes(".vscode/mcp.json")) {
    console.log("[info] .vscode/mcp.json has no wiki-manager entry; to use the wiki in VS Code, run wiki-kit update .");
  }
  const opencodeReady = MCP_CONFIG_FILES.some((file) => file.startsWith("opencode") && validateMcpConfig(targetRoot, file).state === "current");
  for (const file of mcpRefs.absent) {
    if (REQUIRED_MCP_CONFIGS.includes(file)) continue;
    if (opencodeReady && file.startsWith("opencode")) continue;
    console.log(`[info] ${file} has no wiki-manager entry; to use the wiki there, ${setupHint(file)}`);
  }
  if (mcpRefs.additions.length > 0) {
    console.log(`[info] unrelated MCP servers preserved - ${mcpRefs.additions.join(", ")}`);
  }

  const failed = checks.filter((check) => !check.ok);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

// The policy --keep-warm set earlier. A replacement container must get it again.
function currentRestartPolicy(containerName) {
  const result = docker(["inspect", containerName, "--format", "{{.HostConfig.RestartPolicy.Name}}:{{.HostConfig.RestartPolicy.MaximumRetryCount}}"]);
  if (result.status !== 0) return "";
  const [name, retries] = result.stdout.trim().split(":");
  if (!name || name === "no") return "";
  return name === "on-failure" && Number(retries) > 0 ? `${name}:${retries}` : name;
}

function runRunnerCommand(targetRoot, command, { restartPolicy = "" } = {}) {
  const runnerPath = RUNNER_PATH;
  if (!fs.existsSync(runnerPath)) {
    throw new Error(`MCP runner is missing: ${runnerPath}`);
  }

  const result = spawnSync(process.execPath, [runnerPath], {
    cwd: targetRoot,
    env: {
      ...runnerEnv(targetRoot),
      KB_LIFECYCLE_COMMAND: command,
      ...(restartPolicy && !process.env.KB_RESTART_POLICY ? { KB_RESTART_POLICY: restartPolicy } : {}),
    },
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
    // Covers the runner's 120s health wait for a cold first start.
    timeout: 200000,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} failed${result.stderr ? `: ${result.stderr.trim()}` : ""}`
    );
  }
}

function runLifecycle(options) {
  const { targetRoot } = getInstallState(options);
  const keepWarm = options.keepWarm && options.command !== "stop";
  const containerName = deriveResourceNames(targetRoot, process.env).containerName;
  runRunnerCommand(targetRoot, options.command, {
    restartPolicy: keepWarm ? "unless-stopped" : options.command === "stop" ? "" : currentRestartPolicy(containerName),
  });
  if (options.command === "stop") {
    // Also clear what a killed search or schema-report left, unless one is running now.
    const temporary = temporaryContainerName(containerName);
    const lock = temporaryLockFile(temporary);
    if (!fs.existsSync(lock) || lockIsDead(lock)) removeTemporaryContainer({ containerName: temporary });
  }
  if (keepWarm) {
    // A container the runner merely attached to keeps its old policy; set it explicitly.
    const policy = process.env.KB_RESTART_POLICY || "unless-stopped";
    const update = docker(["update", "--restart", policy, containerName]);
    if (update.status !== 0) {
      throw new Error(`could not set restart policy: ${(update.stderr || update.error?.message || "").trim()}`);
    }
    console.log(`Restart policy ${policy} set: the container comes back after a reboot or Docker Desktop restart.`);
  }
  console.log(`Wiki MCP container ${options.command} completed for ${targetRoot}`);
}

// The name of an old image may come from a marker file, which anyone can write.
// Every released version used the same repository.
function isOwnImage(image) {
  const repository = DEFAULT_IMAGE.slice(0, DEFAULT_IMAGE.lastIndexOf(":") + 1);
  return typeof image === "string" && image.startsWith(repository) && /^\w[\w.-]*$/.test(image.slice(repository.length));
}

function isDockerReachable() {
  const daemon = docker(["info", "--format", "{{.ServerVersion}}"]);
  return !daemon.error && daemon.status === 0;
}

// A cached local image is enough to continue when the registry is unreachable.
function pullOrUseCached() {
  const target = process.env.KB_IMAGE || DEFAULT_IMAGE;
  try {
    runPull();
  } catch (pullError) {
    const cached = docker(["image", "inspect", target]);
    if (cached.status !== 0) throw pullError;
    console.warn(`${pullError.message}; continuing with the locally cached ${target}.`);
  }
}

// Nobody watches an unattended update, so it must not leave files that name a version
// whose image cannot be had. Returns whether the image is there now.
function pullBeforeChanges(options) {
  if (options.skipDocker || !isDockerReachable()) return false;
  try {
    pullOrUseCached();
  } catch (error) {
    throw new Error(`${error.message}, and there is no local copy of that image; nothing was changed`);
  }
  return true;
}

// After files are installed, make the service match them: pull the target image,
// replace a container still running an older image, drop the old image tag, and
// start the repository container so the one-time model download happens here
// rather than during the first agent launch. Docker problems only warn because
// the installed files are already usable.
function provisionContainer(targetRoot, previousImage, options) {
  if (options.skipDocker) {
    console.log("Skipped Docker setup; run wiki-kit pull . then wiki-kit start . when ready.");
    return;
  }
  const recovery = "run wiki-kit pull . then wiki-kit start . once Docker is available";
  const target = process.env.KB_IMAGE || DEFAULT_IMAGE;
  const containerName = deriveResourceNames(targetRoot, process.env).containerName;
  try {
    if (!isDockerReachable()) {
      console.warn(`Docker is not reachable; ${recovery}.`);
      return;
    }

    const running = inspectContainerImage(containerName);
    const restartPolicy = currentRestartPolicy(containerName);
    // Pull first so a failed download leaves a working container untouched.
    if (!options.pulled) pullOrUseCached();
    if (running.running && running.imageReference !== target) {
      console.log(`Stopping ${containerName}: it runs ${running.imageReference}, expected ${target}.`);
      runRunnerCommand(targetRoot, "stop");
    }
    for (const oldImage of new Set([previousImage, running.imageReference])) {
      if (oldImage === target || !isOwnImage(oldImage)) continue;
      // Docker refuses while another repository's container still uses the image.
      const removal = docker(["rmi", "--", oldImage]);
      console.log(
        removal.status === 0
          ? `Removed old image ${oldImage}`
          : `Kept old image ${oldImage} (in use or already removed)`
      );
    }
    runRunnerCommand(targetRoot, "start", { restartPolicy });
    console.log(`Wiki MCP container started for ${targetRoot}`);
  } catch (error) {
    const reason = error.message.trim().replace(/\.$/, "");
    console.warn(`Docker setup incomplete: ${reason}. Once this is solved, run wiki-kit pull . then wiki-kit start .`);
  }
}

function runPull() {
  const image = process.env.KB_IMAGE || DEFAULT_IMAGE;
  const result = docker(["pull", image], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker pull failed for ${image}`);
  console.log(`Pulled wiki MCP image: ${image}`);
}

// Calls wiki-manager tools through the managed runner, for agents that have no
// MCP tools in their session (for example after a host startup timeout). The
// runner is started in blocking mode (KB_LAZY_INIT=0), so it brings the container
// up or attaches to it first. The first call waits until `service.containerName`
// has a usable index. Each call is { name, arguments, until?(result) }:
// `until` makes the client poll a tool that refreshes its answer in the background.
function callRunnerTools(targetRoot, calls, service, { timeoutMs = 240000 } = {}) {
  const runnerPath = RUNNER_PATH;
  if (!fs.existsSync(runnerPath)) {
    return Promise.reject(new Error(`MCP runner is missing: ${runnerPath}`));
  }
  return new Promise((resolve, reject) => {
    const child = require("child_process").spawn(process.execPath, [runnerPath], {
      cwd: targetRoot,
      env: { ...runnerEnv(targetRoot), ...service.env, KB_LAZY_INIT: "0" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    service.child = child;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let nextId = 2;
    let index = 0;
    const results = [];
    let pollStarted = 0;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      if (error) reject(error);
      else resolve(results);
    };
    const startTimer = () => setTimeout(
      () => finish(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s. ${stderr.trim()}`.trim())),
      timeoutMs
    );
    let timer = startTimer();
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const sendCall = () => {
      const call = calls[index];
      send({
        jsonrpc: "2.0",
        id: nextId += 1,
        method: "tools/call",
        params: { name: call.name, arguments: call.arguments || {} },
      });
    };
    const payloadOf = (result) => {
      if (result.structuredContent !== undefined && result.structuredContent !== null) {
        const structured = result.structuredContent;
        return structured && typeof structured === "object" && Object.keys(structured).length === 1 && "result" in structured
          ? structured.result
          : structured;
      }
      const text = (result.content || []).map((part) => part.text || "").join("");
      try { return JSON.parse(text); } catch { return text; }
    };

    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      while (stdout.includes("\n")) {
        const newline = stdout.indexOf("\n");
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (!message.result?.serverInfo) return finish(new Error(`initialize failed: ${line}`));
          send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
          // Indexing has its own, longer limit.
          clearTimeout(timer);
          waitForIndex(service.containerName).then(() => {
            if (settled) return;
            timer = startTimer();
            pollStarted = Date.now();
            sendCall();
          }).catch(finish);
        } else if (message.id >= 3) {
          if (message.error) return finish(new Error(message.error.message || line));
          const call = calls[index];
          if (message.result?.isError) {
            const text = (message.result.content || []).map((part) => part.text || "").join(" ");
            return finish(new Error(`${call.name} failed: ${text || line}`));
          }
          const payload = payloadOf(message.result || {});
          const waiting = call.until && !call.until(payload) && Date.now() - pollStarted < (call.pollMs ?? 90000);
          if (waiting) {
            setTimeout(() => { if (!settled) sendCall(); }, 1000);
            continue;
          }
          results.push({ payload, settled: !call.until || call.until(payload) });
          index += 1;
          pollStarted = Date.now();
          if (index >= calls.length) finish();
          else sendCall();
        }
      }
    });
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => {
      if (settled) return;
      // A container that never became healthy may still say why its index failed.
      const { binding } = inspectLoopbackBinding(service.containerName);
      Promise.resolve(binding ? probeHealth(binding) : {}).then(({ body }) => {
        const reason = body?.last_error ? ` The wiki index failed: ${body.last_error}` : "";
        finish(new Error(`MCP runner exited with ${code}. ${stderr.trim()}${reason}`.trim()));
      });
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "wiki-kit-cli", version: readPackageMetadata().version },
      },
    });
  });
}

// schema-report and search use the repository's running container. When there is
// none they start a temporary one under its own name and index volume, so a
// session or `start` that begins meanwhile neither loses its container nor shares
// an index with it. The volume is kept: only the first run indexes everything.
async function withService(targetRoot, action) {
  const managed = deriveResourceNames(targetRoot, process.env);
  if (inspectContainerImage(managed.containerName).running) {
    // The runner replaces a container that does not fit this checkout any more.
    const restartPolicy = process.env.KB_RESTART_POLICY || currentRestartPolicy(managed.containerName);
    return action({ containerName: managed.containerName, env: { KB_RESTART_POLICY: restartPolicy } });
  }
  const containerName = temporaryContainerName(managed.containerName);
  const service = {
    containerName,
    env: {
      KB_CONTAINER_NAME: containerName,
      KB_VOLUME: `${managed.kbVolume}-cli`,
      KB_RESTART_POLICY: "",
      KB_PORT: "",
      KB_FIND_FREE_PORT: "1",
    },
  };
  const release = await lockTemporaryContainer(containerName);
  const cleanUp = () => {
    // A runner that is still at work could start the container again.
    service.interrupted = service.child?.exitCode === null;
    service.child?.kill();
    removeTemporaryContainer(service);
    release();
  };
  const interrupt = (signal) => {
    cleanUp();
    process.exit(128 + os.constants.signals[signal]);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, interrupt);
  try {
    console.error(
      `wiki-kit: no wiki container is running for ${targetRoot}; starting a temporary one and removing it when done.`
    );
    removeTemporaryContainer(service); // left by a run that was killed
    return await action(service);
  } finally {
    cleanUp();
    for (const signal of signals) process.off(signal, interrupt);
  }
}

// The runner cuts container names at 32 characters.
function temporaryContainerName(managedName) {
  return `${managedName.replace(/-kb$/, "").slice(-28).replace(/^-+/, "")}-cli`;
}

function temporaryLockFile(containerName) {
  return path.join(os.tmpdir(), `wiki-kit-${containerName}.lock`);
}

// Killing the runner does not stop a `docker run` it has already issued, so an
// interrupted start is watched for a moment until its container shows up.
function removeTemporaryContainer(service) {
  const deadline = Date.now() + (service.interrupted ? 5000 : 0);
  for (;;) {
    const removal = docker(["rm", "-f", service.containerName]);
    // `rm -f` exits 0 for a missing container too; it prints the name of one it removed.
    if (removal.error || (removal.stdout || "").includes(service.containerName)) break;
    if (!/no such container/i.test(removal.stderr)) {
      // Without a daemon there is no container, and the runner reports that itself.
      if (!/cannot connect|failed to connect|error during connect/i.test(removal.stderr)) {
        console.warn(`wiki-kit: could not remove the temporary container ${service.containerName}: ${removal.stderr.trim()}`);
      }
      break;
    }
    if (Date.now() >= deadline) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
}

// Temporary containers of one repository share a name and a volume, so runs take
// turns. The lock file holds the owner's process id, and the owner touches it all the
// time; a dead owner's lock is void, also when its id belongs to another process now.
const LOCK_REFRESH_MS = 1000;
const LOCK_EXPIRY_MS = 60000;

async function lockTemporaryContainer(containerName) {
  const file = temporaryLockFile(containerName);
  const deadline = Date.now() + 900000;
  let waiting = false;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      // Two waiting runs may clear the same dead lock; the last writer owns it.
      await sleep(100);
      if (fs.readFileSync(file, "utf8") === String(process.pid)) return holdLock(file);
    } catch (error) {
      if (!["EEXIST", "ENOENT", "EPERM"].includes(error.code)) throw error;
    }
    if (lockIsDead(file)) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (!waiting) console.error("wiki-kit: waiting for another search or schema-report of this repository to finish");
    waiting = true;
    if (Date.now() >= deadline) throw new Error(`another search or schema-report still holds ${file}; delete that file if none is running`);
    await sleep(500);
  }
}

function holdLock(file) {
  const refresh = setInterval(() => {
    try { fs.utimesSync(file, new Date(), new Date()); } catch {}
  }, LOCK_REFRESH_MS);
  refresh.unref();
  return () => {
    clearInterval(refresh);
    fs.rmSync(file, { force: true });
  };
}

function lockIsDead(file) {
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > LOCK_EXPIRY_MS) return true;
    const owner = Number(fs.readFileSync(file, "utf8"));
    // Just created and not written yet.
    if (!owner) return Date.now() - fs.statSync(file).mtimeMs > 10000;
    return !isRunning(owner);
  } catch {
    return false;
  }
}

function formatSchemaReport(report) {
  const lines = [];
  const summary = report.summary || {};
  const severity = summary.by_severity;
  lines.push(
    `Wiki schema report: ${report.total_files ?? 0} note(s), ${summary.files_with_issues ?? 0} with issues, ` +
      (severity
        ? `${severity.error ?? 0} error(s), ${severity.warning ?? 0} warning(s), ${severity.info ?? 0} audit hint(s)`
        : `${summary.issue_count ?? 0} issue(s)`)
  );
  for (const file of report.files || []) {
    if (!file.issues?.length) continue;
    lines.push(`${file.source_file}`);
    for (const issue of file.issues) {
      lines.push(`  [${issue.severity}] ${issue.code}: ${issue.message}`);
    }
  }
  return lines;
}

async function runSchemaReport(options) {
  const { targetRoot } = getInstallState(options);
  const [{ payload: report, settled }] = await withService(targetRoot, (service) =>
    callRunnerTools(targetRoot, [
      {
        name: "wiki_schema_report",
        // The first answer is the last cached audit; poll until the refresh lands.
        until: (value) =>
          value?.audit?.stale === false && value.audit.status === "idle" && value.index?.indexing_state === "idle",
      },
    ], service)
  );
  if (!settled && !report?.audit?.last_success_utc) {
    throw new Error(`the schema audit did not finish${report?.audit?.last_error ? `: ${report.audit.last_error}` : ""}. Re-run in a minute`);
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const line of formatSchemaReport(report)) console.log(line);
  }
  if (!settled) {
    console.warn("wiki-kit: the schema audit was still refreshing; findings may be incomplete. Re-run in a minute.");
  }
  const errors = (report.files || []).reduce(
    (count, file) => count + (file.issues || []).filter((issue) => issue.severity === "error").length,
    0
  );
  if (errors > 0 || !settled) process.exitCode = 1;
}

async function runSearch(options) {
  const { targetRoot } = getInstallState(options);
  const args = { query: options.query };
  if (options.topK !== undefined) args.top_k = options.topK;
  if (options.depth) args.depth = options.depth;
  if (options.pathPrefix) args.path_prefix = options.pathPrefix;
  if (options.includeInactive) args.include_inactive = true;
  const [{ payload }] = await withService(targetRoot, (service) =>
    callRunnerTools(targetRoot, [{ name: "wiki_search", arguments: args }], service)
  );
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  for (const item of payload.results || []) {
    const source = item.source || item.packet?.source || "unknown";
    console.log(`${source}  (score ${item.relevance_score ?? "?"})`);
    const text = item.abstract || item.packet?.summary || item.context || "";
    if (text) console.log(`  ${String(text).trim().replace(/\s+/g, " ").slice(0, 240)}`);
  }
  const diagnostics = payload.diagnostics || {};
  console.log(`${(payload.results || []).length} result(s)${diagnostics.message ? `: ${diagnostics.message}` : ""}`);
}

function run(options) {
  dockerRepositoryRoot = path.resolve(options.target);
  if (!options.command || options.command === "help") {
    printUsage();
    return;
  }
  if (options.command === "version") {
    console.log(readPackageMetadata().version);
    return;
  }
  if (options.command === "mcp") {
    runMcpServer();
    return;
  }
  if (options.command === "dismiss-update") {
    runDismissUpdate(options);
    return;
  }
  if (options.command === "schema-report") return runSchemaReport(options);
  if (options.command === "search") return runSearch(options);
  if (options.command === "status") {
    runStatus(options);
    return;
  }
  if (options.command === "doctor") {
    return runDoctor(options);
  }
  if (["start", "stop", "restart"].includes(options.command)) {
    runLifecycle(options);
    return;
  }
  if (options.command === "pull") {
    runPull(options);
    return;
  }
  if (options.command !== "install" && options.command !== "update") {
    throw new Error(`Unknown command: ${options.command}`);
  }
  return runInstall(options);
}

Promise.resolve()
  .then(() => run(parseArgs(process.argv.slice(2))))
  .catch((err) => {
    console.error(`wiki-kit: ${err.message}`);
    process.exit(1);
  });
