const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { compareVersions } = require("./update-check");
const { resolveCommand } = require("./wiki-manager-contract");

// A wiki that APM (or Agent Bundler, which runs APM) installed. APM records hashes of
// what it wrote, so only APM may change those files. The repository controls every
// text read here: nothing from it may reach a command line.

const APM_PACKAGE = "ihorleleka/Local-Rag-Wiki";
const AGENT_BUNDLER = "@ihorleleka/agent-bundler@latest";
const APM_TIMEOUT_MS = 10 * 60 * 1000;
const KIT_PREFIX = "@ihorleleka/wiki-kit@";
const LOCK_FILE = "apm.lock.yaml";
const MAX_READ_BYTES = 4 * 1024 * 1024;
const WIKI_SOURCE = /^(?:(?:https:\/\/|ssh:\/\/git@|git@)?github\.com[/:])?ihorleleka\/local-rag-wiki(?:\.git)?$/i;

// "" for a file that is not there, null for one that cannot be read.
function readText(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size <= MAX_READ_BYTES ? fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "") : null;
  } catch (error) {
    return error.code === "ENOENT" ? "" : null;
  }
}

function contentLines(yaml) {
  return (yaml ?? "").split(/\r?\n/).filter((line) => /^\s*[^\s#]/.test(line));
}

// The lines that belong to a key beside the first line. A list may start in the key's own column.
function block(lines, key) {
  const indent = lines[0]?.search(/\S/) ?? 0;
  const name = new RegExp(`^ {${indent}}["']?${key}["']?:(?:\\s|$)`);
  const start = lines.findIndex((line) => name.test(line)) + 1;
  if (start === 0) return [];
  const length = lines.slice(start).findIndex((line) => line.search(/\S/) < indent + (/^ *- /.test(line) ? 0 : 1));
  return length === -1 ? lines.slice(start) : lines.slice(start, start + length);
}

function scalar(text) {
  const quoted = text.match(/^"([^"]*)"|^'([^']*)'/);
  if (quoted) return quoted[1] ?? quoted[2];
  const comment = text.search(/\s#/);
  return (comment === -1 ? text : text.slice(0, comment)).trim();
}

// The items of all block lists in these YAML lines, nested ones too: `text` for a plain
// item, `keys` with the item's own simple values for a mapping. Each line is read once,
// and no expression goes back over a line, so a hostile file cannot make this slow.
function listItems(lines) {
  const items = [];
  const open = []; // the items this line can belong to, the innermost last
  const add = (keys, text) => {
    const pair = text.match(/^([\w-]+):\s+(.*)$/s);
    if (pair) keys.set(pair[1], scalar(pair[2]));
  };
  for (const line of lines) {
    const indent = line.search(/\S/);
    while (open.length > 0 && indent <= open.at(-1).indent) open.pop();
    if (indent === open.at(-1)?.column) add(open.at(-1).keys, line.slice(indent));
    const start = line.match(/^( *)(- +)(?=\S)/);
    if (!start) continue;
    const column = start[0].length;
    const keys = new Map();
    add(keys, line.slice(column));
    items.push({ text: scalar(line.slice(column)), keys });
    open.push({ indent, column, keys });
  }
  return items;
}

// The exact version an apm.yml, or a bundle of them, asks for; null for a branch or none.
function wikiPin(yaml) {
  for (const { text, keys } of listItems(contentLines(yaml))) {
    const hash = text.indexOf("#");
    const [source, ref] = keys.has("git") ? [keys.get("git"), keys.get("ref")] : [text.slice(0, hash), text.slice(hash + 1)];
    if (WIKI_SOURCE.test(source) && compareVersions(ref, ref) === 0) return ref;
  }
  return null;
}

function pinnedVersion(root) {
  return wikiPin(readText(path.join(root, "apm.yml")));
}

function findBundleFile(root) {
  for (let directory = path.resolve(root); ; directory = path.dirname(directory)) {
    const file = path.join(directory, ".agentbundle.yaml");
    if (wikiPin(readText(file))) return file;
    if (path.dirname(directory) === directory) return null;
  }
}

// An unresolved merge conflict can hold both states of the install.
function readLock(root) {
  const lock = readText(path.join(root, LOCK_FILE));
  return /^<<<<<<< /m.test(lock ?? "") ? null : lock;
}

// Such a lock leaves open whether APM installed the wiki; findApmInstall gives null.
function isLockUnreadable(root) {
  return readLock(root) === null;
}

// The MCP server APM set up, for whichever clients: { version }, null when that is not
// an exact one. null when APM set up none.
function lockedServer(root) {
  const server = block(block(contentLines(readLock(root)), "mcp_configs"), "wiki-manager");
  if (server.length === 0) return null;
  const version = listItems(server).find(({ text }) => text.startsWith(KIT_PREFIX))?.text.slice(KIT_PREFIX.length);
  return { version: compareVersions(version, version) === 0 ? version : null };
}

function findApmInstall(root) {
  // Other parts of the lock name the packages again.
  const entry = listItems(block(contentLines(readLock(root)), "dependencies")).find(({ keys }) => WIKI_SOURCE.test(keys.get("repo_url")))?.keys;
  if (!entry) return null;
  const owner = entry.get("resolved_by");
  const indirect = Number(entry.get("depth")) >= 2 || (owner && owner !== "null");
  // `via` is printed, so nothing but a plain package name may come out of the lock.
  const via = /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(owner) ? owner : "another package";
  return { pinned: pinnedVersion(root) !== null, via: indirect ? via : null, bundleFile: findBundleFile(root) };
}

function endProcessTree(child) {
  try {
    if (process.platform === "win32") {
      const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      spawnSync(taskkill, ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true, timeout: 10000 });
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    // It has just ended by itself.
  }
}

// Runs APM through Agent Bundler, which finds or downloads it. `args` must be constants
// or this kit's own version: on Windows a shell reads them. Nothing can wait for input,
// so git, which would ask on the console, is told not to.
async function runApm({ root, args, env = process.env, timeoutMs = APM_TIMEOUT_MS }) {
  const npx = resolveCommand("npx", { env, repositoryRoot: root });
  const allArgs = ["-y", AGENT_BUNDLER, "apm", ...args];
  const quietEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const options = { cwd: root, env: quietEnv, stdio: ["ignore", "inherit", "inherit"], windowsHide: true };
  // Node starts a .cmd file only through a shell. The path of npx comes from a variable,
  // because cmd.exe would replace a %NAME% inside it. The other setting keeps cmd.exe
  // from running a program that lies in the repository.
  const child = process.platform === "win32"
    ? spawn(`"%WIKI_KIT_NPX%" ${allArgs.join(" ")}`, { ...options, shell: true, env: { ...quietEnv, WIKI_KIT_NPX: npx, NoDefaultCurrentDirectoryInExePath: "1" } })
    : spawn(npx, allArgs, { ...options, detached: true });
  // Its own process group, needed to end the whole tree, does not get Ctrl-C from a
  // terminal. On Windows the console sends it to every process.
  const forward = (signal) => {
    if (process.platform === "win32") return;
    try { process.kill(-child.pid, signal); } catch { /* It has just ended by itself. */ }
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, forward);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        endProcessTree(child);
        resolve({ code: null, timedOut: true });
      }, timeoutMs);
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, timedOut: false }));
    });
  } finally {
    clearTimeout(timer);
    for (const signal of signals) process.off(signal, forward);
  }
}

module.exports = { APM_PACKAGE, LOCK_FILE, findApmInstall, isLockUnreadable, lockedServer, pinnedVersion, runApm };
