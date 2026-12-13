#!/usr/bin/env node

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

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
const CLAUDE_MANAGED_ENV = { MCP_TIMEOUT: "150000" };
const VSCODE_MANAGED_SETTINGS = {
  "chat.mcp.autostart": "newAndOutdated",
  "chat.mcp.discovery.enabled": { "claude-desktop": true, windsurf: true },
};
const CODEX_TOOLS = ["wiki_search", "wiki_read", "wiki_list", "wiki_tree", "wiki_schema_report", "wiki_write", "wiki_capture"];
const {
  COMPATIBILITY,
  DEFAULT_IMAGE,
  classifyCompatibility,
  deriveResourceNames,
} = require(CONTRACT_PATH);
let packageMetadata = null;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function removePath(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function copyFile(source, target) {
  ensureDir(path.dirname(target));
  fs.copyFileSync(source, target);
}

function copyDirectory(source, target) {
  ensureDir(target);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(sourcePath, targetPath);
    } else if (entry.isFile()) {
      copyFile(sourcePath, targetPath);
    }
  }
}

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

function removeLegacySkillDirs(agentsRoot) {
  const skillsRoot = path.join(agentsRoot, "skills");
  const removed = [];
  for (const skillName of LEGACY_SKILL_DIRS) {
    const skillPath = path.join(skillsRoot, skillName);
    if (!fs.existsSync(skillPath)) continue;
    removePath(skillPath);
    removed.push(path.relative(agentsRoot, skillPath));
  }
  return removed;
}

function normalizeTrailingNewline(content) {
  return content.replace(/\s*$/, "\n");
}

// Earlier versions shipped a managed policy section in AGENTS.md and an
// @AGENTS.md import in CLAUDE.md. The kit no longer ships either file: the skill
// and the MCP server instructions carry the workflow. Remove only our managed
// text; delete the file when nothing else remains.
function stripManagedPolicy(existing) {
  const beginIndex = existing.indexOf(AGENTS_POLICY_BEGIN);
  const endIndex = beginIndex === -1 ? -1 : existing.indexOf(AGENTS_POLICY_END, beginIndex);
  if (beginIndex !== -1 && endIndex !== -1) {
    return joinAround(existing.slice(0, beginIndex), existing.slice(endIndex + AGENTS_POLICY_END.length));
  }
  const signature = "This repository uses `$wiki` as the governed project knowledge workflow.";
  const finalSentence =
    "Keep responses concise by default: changed files, verification, and decision-changing context.";
  const signatureIndex = existing.indexOf(signature);
  const finalIndex = signatureIndex === -1 ? -1 : existing.indexOf(finalSentence, signatureIndex);
  if (signatureIndex === -1 || finalIndex === -1) return existing;
  const blockStart = existing.lastIndexOf("## Knowledge Governance", signatureIndex);
  if (blockStart === -1) return existing;
  const finalLineEnd = existing.indexOf("\n", finalIndex + finalSentence.length);
  return joinAround(existing.slice(0, blockStart), finalLineEnd === -1 ? "" : existing.slice(finalLineEnd + 1));
}

function joinAround(before, after) {
  const head = before.trimEnd();
  const tail = after.trimStart();
  if (!head && !tail) return "";
  return `${head}${head && tail ? "\n\n" : ""}${tail}`.replace(/\s*$/, "\n");
}

function retireManagedPolicy(targetPath) {
  if (!fs.existsSync(targetPath)) return undefined;
  const existing = fs.readFileSync(targetPath, "utf8");
  const stripped = stripManagedPolicy(existing);
  if (stripped === existing) return undefined;
  if (!stripped.trim()) {
    fs.rmSync(targetPath, { force: true });
    return "deleted";
  }
  fs.writeFileSync(targetPath, stripped, "utf8");
  return "managed section removed";
}

function readJsonConfig(file) {
  return JSON.parse(stripJsonComments(fs.readFileSync(file, "utf8")));
}

function stripJsonComments(content) {
  let output = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < content.length; i += 1) {
    const char = content[i];
    const next = content[i + 1];

    if (inLineComment) {
      if (char === "\n" || char === "\r") {
        inLineComment = false;
        output += char;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (!inString && char === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (!inString && char === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    output += char;

    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === "\"") {
      inString = !inString;
    }
  }

  return output.replace(/,\s*([}\]])/g, "$1");
}

function scanJsonc(content) {
  const tokens = [];
  let index = 0;
  while (index < content.length) {
    const char = content[index];
    if (/\s/.test(char)) {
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
      tokens.push({ type: "string", start, end: index, value: JSON.parse(raw) });
      continue;
    }
    if ("{}[]:,".includes(char)) {
      tokens.push({ type: char, start: index, end: index + 1, value: char });
      index += 1;
      continue;
    }
    const start = index;
    while (index < content.length && !/[\s{}\[\]:,]/.test(content[index])) index += 1;
    tokens.push({ type: "literal", start, end: index, value: content.slice(start, index) });
  }
  return tokens;
}

function parseJsoncTree(content) {
  const tokens = scanJsonc(content);
  function parseValue(position) {
    const token = tokens[position];
    if (!token) throw new Error("missing JSONC value");
    if (token.type === "{") {
      const properties = new Map();
      let cursor = position + 1;
      while (tokens[cursor]?.type !== "}") {
        const key = tokens[cursor];
        if (key?.type !== "string" || tokens[cursor + 1]?.type !== ":") {
          throw new Error("malformed JSONC object");
        }
        const parsed = parseValue(cursor + 2);
        properties.set(key.value, { key, value: parsed.node });
        cursor = parsed.next;
        if (tokens[cursor]?.type === ",") cursor += 1;
        else if (tokens[cursor]?.type !== "}") throw new Error("malformed JSONC object separator");
      }
      return {
        node: { type: "object", start: token.start, end: tokens[cursor].end, close: tokens[cursor], properties },
        next: cursor + 1,
      };
    }
    if (token.type === "[") {
      let cursor = position + 1;
      while (tokens[cursor]?.type !== "]") {
        const parsed = parseValue(cursor);
        cursor = parsed.next;
        if (tokens[cursor]?.type === ",") cursor += 1;
        else if (tokens[cursor]?.type !== "]") throw new Error("malformed JSONC array separator");
      }
      return {
        node: { type: "array", start: token.start, end: tokens[cursor].end, close: tokens[cursor] },
        next: cursor + 1,
      };
    }
    if (!["string", "literal"].includes(token.type)) throw new Error("malformed JSONC value");
    return { node: { type: "scalar", start: token.start, end: token.end }, next: position + 1 };
  }
  const parsed = parseValue(0);
  if (parsed.next !== tokens.length) throw new Error("unexpected JSONC content after root");
  return parsed.node;
}

function lineIndentAt(content, offset) {
  const lineStart = content.lastIndexOf("\n", offset - 1) + 1;
  return content.slice(lineStart, offset).match(/^\s*/)?.[0] || "";
}

function renderJsonValue(value, indent) {
  return JSON.stringify(value, null, 2).replace(/\n/g, `\n${indent}`);
}

function setJsoncPath(content, propertyPath, value) {
  const root = parseJsoncTree(content);
  if (root.type !== "object") throw new Error("JSONC root must be an object");
  let parent = root;
  for (let depth = 0; depth < propertyPath.length - 1; depth += 1) {
    const segment = propertyPath[depth];
    const property = parent.properties.get(segment);
    if (!property || property.value.type !== "object") {
      let nested = value;
      for (let tail = propertyPath.length - 1; tail > depth; tail -= 1) {
        nested = { [propertyPath[tail]]: nested };
      }
      return setJsoncPath(content, propertyPath.slice(0, depth + 1), nested);
    }
    parent = property.value;
  }

  const key = propertyPath[propertyPath.length - 1];
  const existing = parent.properties.get(key);
  if (existing) {
    const indent = lineIndentAt(content, existing.key.start);
    return `${content.slice(0, existing.value.start)}${renderJsonValue(value, indent)}${content.slice(existing.value.end)}`;
  }

  const parentIndent = lineIndentAt(content, parent.start);
  const childIndent = `${parentIndent}  `;
  const beforeClose = content.slice(parent.start + 1, parent.close.start);
  const hasProperties = parent.properties.size > 0;
  const hasTrailingComma = /,\s*(?:(?:\/\/[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/)|\s)*$/.test(beforeClose);
  const prefix = hasProperties ? (hasTrailingComma ? "\n" : ",\n") : "\n";
  const insertion = `${prefix}${childIndent}${JSON.stringify(key)}: ${renderJsonValue(value, childIndent)}\n${parentIndent}`;
  return `${content.slice(0, parent.close.start)}${insertion}${content.slice(parent.close.start)}`;
}

function removeExistingCodexWikiBlock(content) {
  const lines = content.split(/\r?\n/);
  const output = [];
  let skipping = false;

  for (const line of lines) {
    const table = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (table) {
      const name = table[1];
      if (name === "mcp_servers.wiki-manager" || name.startsWith("mcp_servers.wiki-manager.")) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) output.push(line);
  }

  return output.join("\n").replace(/\s*$/, "\n");
}

function mergeCodexToml(existing, templateContent) {
  const block = templateContent.trim();
  const withoutOldWikiBlock = removeExistingCodexWikiBlock(existing);
  if (!withoutOldWikiBlock.trim()) return `${block}\n`;
  return `${withoutOldWikiBlock.trimEnd()}\n\n${block}\n`;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function codexWikiManagerEntry(content) {
  const lines = content.split(/\r?\n/);
  const header = "[mcp_servers.wiki-manager]";
  const start = lines.findIndex((line) => line.trim() === header);
  if (start === -1) return null;
  const block = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^\s*\[/.test(lines[index])) break;
    block.push(lines[index]);
  }
  const text = block.join("\n");
  const command = text.match(/^\s*command\s*=\s*"([^"]+)"\s*$/m)?.[1];
  const argsBody = text.match(/^\s*args\s*=\s*\[([^\]]*)\]\s*$/m)?.[1];
  if (!command || argsBody === undefined) return { malformed: true };
  const args = [...argsBody.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
  return { command, args };
}

function commandWorks(command, args) {
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
  });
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
  const result = spawnSync("docker", ["inspect", containerName], {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
  });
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
  const imageResult = spawnSync("docker", ["image", "inspect", imageReference], {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
  });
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
  const result = spawnSync(
    "docker",
    ["inspect", containerName, "--format", "{{json (index (index .NetworkSettings.Ports \"1111/tcp\") 0)}}"],
    { cwd: process.cwd(), encoding: "utf8", stdio: "pipe", windowsHide: true }
  );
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
    const response = await fetch(`http://127.0.0.1:${binding.HostPort}/health`, {
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    return { ok: response.ok && body.status === "ok", detail: JSON.stringify(body) };
  } catch (error) {
    return { ok: false, detail: error.message };
  }
}

function probeMcpRunner(runnerPath, targetRoot) {
  return new Promise((resolve) => {
    const child = require("child_process").spawn(process.execPath, [runnerPath], {
      cwd: targetRoot,
      env: { ...process.env, KB_ATTACH_ONLY: "1" },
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
            params: { name: "wiki_list", arguments: {} },
          });
        } else if (message.id === 3) {
          if (message.error || message.result?.isError) {
            finish({ ok: false, detail: `wiki_list failed: ${line}` });
          } else {
            finish({ ok: true, detail: "initialize, tools/list, and read-only wiki_list succeeded" });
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
  wiki-kit install [target] [--skip-root] [--skip-docker]
  wiki-kit update [target] [--skip-root] [--skip-docker]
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

install and update add the wiki skill, register the wiki-manager MCP server in
.mcp.json and .vscode/mcp.json (and refresh existing Codex and opencode entries),
set MCP_TIMEOUT for Claude Code, and remove files older versions delivered.
With APM, \`apm install ihorleleka/Local-Rag-Wiki\` delivers the skill and MCP
entries for every supported client instead.

schema-report and search use the same wiki-manager service as the MCP tools, so
they work when an agent session has no wiki_* tools. They start the container if needed.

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

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--force") {
      // Accepted for old update wrappers; files are always refreshed now.
    } else if (arg === "--agents-dir") {
      // Accepted and ignored: nothing is installed into an agents directory anymore.
      if (!args.shift()) throw new Error("--agents-dir requires a value");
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

  if (options.command === "search") {
    // Both are required so `search .` is never mistaken for the query ".".
    if (positionals.length !== 2) throw new Error('search takes a target and a query: wiki-kit search . "<query>"');
    [options.target, options.query] = positionals;
  } else if (positionals.length > 0) {
    options.target = positionals[positionals.length - 1];
  }

  return options;
}

// The one MCP definition every client config points at. The runner ships in the
// npm package, so nothing but this entry lands in the repository.
function wikiManagerEntry() {
  const { name, version } = readPackageMetadata();
  return { command: "npx", args: ["-y", `${name}@${version}`, "mcp"] };
}

function writeTextFile(file, content) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, content, "utf8");
}

function mergeServerEntry(targetPath, propertyPath, entry) {
  let content = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : "{}\n";
  // Validate before editing so malformed user configuration is never replaced.
  if (fs.existsSync(targetPath)) readJsonConfig(targetPath);
  content = setJsoncPath(content, propertyPath, entry);
  writeTextFile(targetPath, normalizeTrailingNewline(content));
}

function mergeMcpJson(targetRoot) {
  mergeServerEntry(path.join(targetRoot, ".mcp.json"), ["mcpServers", "wiki-manager"], wikiManagerEntry());
  return ".mcp.json";
}

function mergeVscodeMcp(targetRoot) {
  mergeServerEntry(path.join(targetRoot, ".vscode", "mcp.json"), ["servers", "wiki-manager"], {
    type: "stdio",
    ...wikiManagerEntry(),
    cwd: "${workspaceFolder}",
  });
  return ".vscode/mcp.json";
}

function opencodeEntry() {
  const { command, args } = wikiManagerEntry();
  return { type: "local", enabled: true, timeout: 150000, command: [command, ...args] };
}

function codexBlock() {
  const { command, args } = wikiManagerEntry();
  return [
    "[mcp_servers.wiki-manager]",
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((arg) => JSON.stringify(arg)).join(", ")}]`,
    "startup_timeout_sec = 150.0",
    "tool_timeout_sec = 120.0",
    ...CODEX_TOOLS.flatMap((tool) => ["", `[mcp_servers.wiki-manager.tools.${tool}]`, 'approval_mode = "approve"']),
  ].join("\n");
}

// Codex and opencode entries are refreshed only where they already exist; APM
// (or the user) creates them. A stale pre-npx runner path would otherwise break.
function refreshExistingClientConfigs(targetRoot) {
  const refreshed = [];
  for (const file of ["opencode.jsonc", "opencode.json"]) {
    const target = path.join(targetRoot, file);
    if (!fs.existsSync(target)) continue;
    const config = readJsonConfig(target);
    const servers = config.mcp?.servers && typeof config.mcp.servers === "object" ? config.mcp.servers : config.mcp;
    if (!servers?.["wiki-manager"]) continue;
    let content = fs.readFileSync(target, "utf8");
    const pathToEntry = config.mcp?.servers ? ["mcp", "servers", "wiki-manager"] : ["mcp", "wiki-manager"];
    content = setJsoncPath(content, pathToEntry, opencodeEntry());
    // opencode loads AGENTS.md natively, so drop the entry earlier versions added.
    const current = JSON.parse(stripJsonComments(content));
    if (Array.isArray(current.instructions) && current.instructions.includes("AGENTS.md")) {
      const kept = current.instructions.filter((entry) => entry !== "AGENTS.md");
      if (kept.length > 0) content = setJsoncPath(content, ["instructions"], kept);
    }
    writeTextFile(target, normalizeTrailingNewline(content));
    refreshed.push(file);
  }
  const codex = path.join(targetRoot, ".codex", "config.toml");
  if (fs.existsSync(codex) && codexWikiManagerEntry(fs.readFileSync(codex, "utf8"))) {
    writeTextFile(codex, mergeCodexToml(fs.readFileSync(codex, "utf8"), codexBlock()));
    refreshed.push(".codex/config.toml");
  }
  return refreshed;
}

// Claude Code gives an MCP server 30 s to start unless MCP_TIMEOUT says otherwise.
// Merge only the missing key: a value the user chose (even a smaller one) stays theirs.
function mergeClaudeSettings(targetRoot) {
  const target = path.join(targetRoot, ".claude", "settings.json");
  let content = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "{}\n";
  if (fs.existsSync(target)) readJsonConfig(target);
  const existing = JSON.parse(stripJsonComments(content));
  for (const [name, value] of Object.entries(CLAUDE_MANAGED_ENV)) {
    if (existing.env && typeof existing.env === "object" && Object.hasOwn(existing.env, name)) continue;
    content = setJsoncPath(content, ["env", name], value);
  }
  writeTextFile(target, normalizeTrailingNewline(content));
  return ".claude/settings.json";
}

function mergeVscodeSettings(targetRoot) {
  const target = path.join(targetRoot, ".vscode", "settings.json");
  let content = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "{}\n";
  if (fs.existsSync(target)) readJsonConfig(target);
  for (const [key, value] of Object.entries(VSCODE_MANAGED_SETTINGS)) {
    content = setJsoncPath(content, [key], value);
  }
  writeTextFile(target, normalizeTrailingNewline(content));
  return ".vscode/settings.json";
}

function installSkills(targetRoot) {
  const installed = [];
  for (const { dir, files } of SKILL_COPIES) {
    const targetDir = path.join(targetRoot, dir);
    removePath(targetDir);
    for (const relativePath of files) {
      copyFile(path.join(SKILLS_SOURCE, "wiki", relativePath), path.join(targetDir, relativePath));
    }
    installed.push(dir);
  }
  removeLegacySkillDirs(path.join(targetRoot, ".agents"));
  return installed;
}

// Earlier versions copied the runner, contract, manifest, update wrappers and an
// install marker into .agents/ (or a custom directory), a forked MCP client into
// .dsh/, and a managed block into .gitattributes. Remove exactly those files and
// keep anything the user added next to them.
function removeLegacyPayload(targetRoot) {
  const removed = [];
  const agentDirs = new Set([".agents"]);
  for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && fs.existsSync(path.join(targetRoot, entry.name, LEGACY_MARKER_FILE))) agentDirs.add(entry.name);
  }
  const drop = (relativePath, guard) => {
    const target = path.join(targetRoot, relativePath);
    if (!fs.existsSync(target)) return;
    if (guard && !guard(fs.readFileSync(target, "utf8"))) return;
    fs.rmSync(target, { force: true });
    removed.push(relativePath.replace(/\\/g, "/"));
  };
  const tidy = (relativePath) => {
    const target = path.join(targetRoot, relativePath);
    try {
      if (fs.existsSync(target) && fs.readdirSync(target).length === 0) fs.rmdirSync(target);
    } catch {
      // Not empty or in use: leave it.
    }
  };
  for (const dir of agentDirs) {
    for (const file of [
      "run-wiki-manager.mcp.js", "wiki-manager-contract.js", "wiki-manager-manifest.js",
      "update-wiki-kit.cmd", "update-wiki-kit.sh", LEGACY_MARKER_FILE,
      "integrations/local-rag-wiki.integration.json", "plugins/marketplace.json",
    ]) drop(`${dir}/${file}`);
    drop(`${dir}/package.json`, (text) => /"type"\s*:\s*"commonjs"/.test(text) && text.length < 100);
    drop(`${dir}/README.md`, (text) => text.startsWith("# Wiki Kit"));
    for (const sub of ["integrations", "plugins"]) tidy(`${dir}/${sub}`);
    if (dir !== ".agents") {
      // A custom directory only existed for the kit: drop its managed skill copy too.
      removePath(path.join(targetRoot, dir, "skills", "wiki"));
      removeLegacySkillDirs(path.join(targetRoot, dir));
      for (const sub of ["skills"]) tidy(`${dir}/${sub}`);
    }
    tidy(dir);
  }
  drop(".dsh/.dsh-mcp-client.js", (text) => text.includes("Workspace-delivered fork of @deepseek-ai/dsh-mcp-client"));
  drop(".dsh/README.md", (text) => text.startsWith("# DeepSeek Harness integration"));
  drop(".dsh/package.json", (text) => /"type"\s*:\s*"module"/.test(text) && text.length < 100);
  drop(".dsh/mcp.servers.yml", (text) => /^servers:\s*\r?\n\s+wiki-manager:/m.test(text) && !/^ {2}(?!wiki-manager)[^\s#]/m.test(text));
  tidy(".dsh");

  const attributes = path.join(targetRoot, ".gitattributes");
  if (fs.existsSync(attributes)) {
    const existing = fs.readFileSync(attributes, "utf8");
    const begin = existing.indexOf(GITATTRIBUTES_BEGIN);
    const end = begin === -1 ? -1 : existing.indexOf(GITATTRIBUTES_END, begin);
    if (begin !== -1 && end !== -1) {
      const rest = joinAround(existing.slice(0, begin), existing.slice(end + GITATTRIBUTES_END.length));
      if (rest.trim()) fs.writeFileSync(attributes, rest, "utf8");
      else fs.rmSync(attributes, { force: true });
      removed.push(".gitattributes (managed block)");
    }
  }
  return removed;
}

function legacyPayloadPresent(targetRoot) {
  const markers = [".agents"];
  for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && fs.existsSync(path.join(targetRoot, entry.name, LEGACY_MARKER_FILE))) markers.push(entry.name);
  }
  const files = markers.flatMap((dir) => ["run-wiki-manager.mcp.js", "wiki-manager-contract.js", LEGACY_MARKER_FILE].map((file) => `${dir}/${file}`));
  files.push(".dsh/.dsh-mcp-client.js");
  return files.filter((file) => fs.existsSync(path.join(targetRoot, file)));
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
  const previousImage = readLegacyImage(targetRoot);
  const skills = installSkills(targetRoot);
  console.log(`${options.command === "install" ? "Installed" : "Updated"} wiki skill in ${skills.join(", ")}`);

  if (options.skipRoot) {
    console.log("Skipped MCP configuration (--skip-root).");
  } else {
    const merged = [
      mergeMcpJson(targetRoot),
      mergeVscodeMcp(targetRoot),
      ...refreshExistingClientConfigs(targetRoot),
      mergeClaudeSettings(targetRoot),
      mergeVscodeSettings(targetRoot),
    ];
    console.log(`Configured: ${merged.join(", ")}`);
    const retired = RETIRED_POLICY_FILES
      .map((name) => [name, retireManagedPolicy(path.join(targetRoot, name))])
      .filter(([, outcome]) => outcome)
      .map(([name, outcome]) => `${name} (${outcome})`);
    if (retired.length > 0) console.log(`Removed retired root assets: ${retired.join(", ")}`);
    const legacy = removeLegacyPayload(targetRoot);
    if (legacy.length > 0) console.log(`Removed files delivered by older versions: ${legacy.join(", ")}`);
  }
  provisionContainer(targetRoot, previousImage, options);
}

function resolveTarget(options) {
  const targetRoot = path.resolve(process.cwd(), options.target);
  if (!fs.existsSync(targetRoot) || !fs.statSync(targetRoot).isDirectory()) {
    throw new Error(`Target directory does not exist: ${targetRoot}`);
  }
  return targetRoot;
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
const REQUIRED_MCP_CONFIGS = [".mcp.json", ".vscode/mcp.json"];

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
      const content = fs.readFileSync(configPath, "utf8");
      entry = codexWikiManagerEntry(content);
      additions = [...content.matchAll(/^\s*\[mcp_servers\.([^\.\]]+)\]\s*$/gm)]
        .map((match) => match[1])
        .filter((name) => name !== "wiki-manager").length;
      if (entry?.malformed) return { state: "invalid", detail: "wiki-manager TOML entry is malformed", additions };
    } else {
      const config = readJsonConfig(configPath);
      if (!config || typeof config !== "object" || Array.isArray(config)) {
        return { state: "invalid", detail: "top-level config is not an object", additions: 0 };
      }
      let servers;
      if (configFile === ".vscode/mcp.json") servers = config.servers;
      else if (configFile === ".mcp.json") servers = config.mcpServers;
      else servers = config.mcp?.servers && typeof config.mcp.servers === "object" ? config.mcp.servers : config.mcp;
      if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
        return { state: "changed", detail: "wiki-manager server collection is missing", additions: 0 };
      }
      entry = servers["wiki-manager"];
      additions = Object.keys(servers).filter((name) => name !== "wiki-manager").length;
    }
    if (!entry) return { state: "changed", detail: "wiki-manager entry is missing", additions };
    if (typeof entry !== "object" || Array.isArray(entry)) {
      return { state: "invalid", detail: "wiki-manager entry is malformed", additions };
    }
    const opencode = configFile.startsWith("opencode");
    const command = opencode ? entry.command?.[0] : entry.command;
    const args = opencode ? entry.command?.slice(1) : entry.args;
    const launch = validateLaunch(command, args);
    if (launch.state === "current" && configFile === ".vscode/mcp.json" && entry.cwd !== "${workspaceFolder}") {
      return { state: "changed", detail: "VS Code wiki-manager entry must set cwd to ${workspaceFolder}", additions };
    }
    return { ...launch, additions };
  } catch (error) {
    return { state: "invalid", detail: `unreadable or invalid: ${error.message}`, additions: 0 };
  }
}

function checkMcpReferences(targetRoot) {
  const result = { ok: [], changed: [], missing: [], invalid: [], additions: [] };
  for (const configFile of MCP_CONFIG_FILES) {
    const validation = validateMcpConfig(targetRoot, configFile);
    if (validation.state === "missing" && !REQUIRED_MCP_CONFIGS.includes(configFile)) continue;
    if (validation.state === "current") result.ok.push(configFile);
    if (validation.state === "changed") result.changed.push(`${configFile}: ${validation.detail}`);
    if (validation.state === "missing") result.missing.push(configFile);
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
  const legacy = legacyPayloadPresent(targetRoot);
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
  printList("Invalid MCP configs", mcpRefs.invalid);
  printList("MCP configs with unrelated user servers", mcpRefs.additions);
}

async function runDoctor(options) {
  const { targetRoot } = getInstallState(options);
  const checks = [];
  const addCheck = (ok, label, detail = "", recovery = "") =>
    checks.push({ ok, label, detail, recovery });
  const mcpRefs = checkMcpReferences(targetRoot);
  const legacy = legacyPayloadPresent(targetRoot);
  const nodeCheck = commandWorks(process.execPath, ["--version"]);
  const dockerCommand = process.env.WIKI_KIT_DOCKER_COMMAND || "docker";
  const dockerPrefixArgs = process.env.WIKI_KIT_DOCKER_PREFIX_ARGS
    ? JSON.parse(process.env.WIKI_KIT_DOCKER_PREFIX_ARGS)
    : [];
  const doctorDocker = (args) => commandWorks(dockerCommand, [...dockerPrefixArgs, ...args]);
  const dockerCheck = doctorDocker(["--version"]);

  for (const skill of skillState(targetRoot)) addCheck(skill.present, `wiki skill is present in ${skill.dir}`, "", "run wiki-kit update .");
  addCheck(fs.existsSync(RUNNER_PATH), "packaged MCP runner is present");
  addCheck(legacy.length === 0, "no files from older wiki-kit versions remain", legacy.join(", "), "run wiki-kit update .");
  addCheck(
    mcpRefs.invalid.length === 0 && mcpRefs.changed.length === 0,
    "managed wiki-manager entries are current",
    [...mcpRefs.changed, ...mcpRefs.invalid].join("; ")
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

  if (mcpRefs.missing.length > 0) {
    console.log(`[info] optional MCP configs missing - ${mcpRefs.missing.join(", ")}`);
  }
  if (mcpRefs.additions.length > 0) {
    console.log(`[info] unrelated MCP servers preserved - ${mcpRefs.additions.join(", ")}`);
  }

  const failed = checks.filter((check) => !check.ok);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

function runRunnerCommand(targetRoot, command, { keepWarm = false } = {}) {
  const runnerPath = RUNNER_PATH;
  if (!fs.existsSync(runnerPath)) {
    throw new Error(`MCP runner is missing: ${runnerPath}`);
  }

  const result = spawnSync(process.execPath, [runnerPath], {
    cwd: targetRoot,
    env: {
      ...process.env,
      KB_LIFECYCLE_COMMAND: command,
      ...(keepWarm && !process.env.KB_RESTART_POLICY ? { KB_RESTART_POLICY: "unless-stopped" } : {}),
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
  runRunnerCommand(targetRoot, options.command, { keepWarm });
  if (keepWarm) {
    // A container the runner merely attached to keeps its old policy; set it explicitly.
    const containerName = deriveResourceNames(targetRoot, process.env).containerName;
    const policy = process.env.KB_RESTART_POLICY || "unless-stopped";
    const update = spawnSync("docker", ["update", "--restart", policy, containerName], {
      encoding: "utf8",
      stdio: "pipe",
      windowsHide: true,
    });
    if (update.status !== 0) {
      throw new Error(`could not set restart policy: ${(update.stderr || update.error?.message || "").trim()}`);
    }
    console.log(`Restart policy ${policy} set: the container comes back after a reboot or Docker Desktop restart.`);
  }
  console.log(`Wiki MCP container ${options.command} completed for ${targetRoot}`);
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
    const daemon = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      encoding: "utf8",
      stdio: "pipe",
      windowsHide: true,
    });
    if (daemon.error || daemon.status !== 0) {
      console.warn(`Docker is not reachable; ${recovery}.`);
      return;
    }

    const running = inspectContainerImage(containerName);
    // Pull first so a failed download leaves a working container untouched.
    // A cached local image is enough to continue when the registry is unreachable.
    try {
      runPull();
    } catch (pullError) {
      const cached = spawnSync("docker", ["image", "inspect", target], {
        encoding: "utf8",
        stdio: "pipe",
        windowsHide: true,
      });
      if (cached.status !== 0) throw pullError;
      console.warn(`${pullError.message}; continuing with the locally cached ${target}.`);
    }
    if (running.running && running.imageReference !== target) {
      console.log(`Stopping ${containerName}: it runs ${running.imageReference}, expected ${target}.`);
      runRunnerCommand(targetRoot, "stop");
    }
    for (const oldImage of new Set([previousImage, running.imageReference])) {
      if (!oldImage || oldImage === target) continue;
      // Docker refuses while another repository's container still uses the image.
      const removal = spawnSync("docker", ["rmi", oldImage], {
        encoding: "utf8",
        stdio: "pipe",
        windowsHide: true,
      });
      console.log(
        removal.status === 0
          ? `Removed old image ${oldImage}`
          : `Kept old image ${oldImage} (in use or already removed)`
      );
    }
    runRunnerCommand(targetRoot, "start");
    console.log(`Wiki MCP container started for ${targetRoot}`);
  } catch (error) {
    console.warn(`Docker setup incomplete: ${error.message}. ${recovery}.`);
  }
}

function runPull() {
  const image = process.env.KB_IMAGE || DEFAULT_IMAGE;
  const result = spawnSync("docker", ["pull", image], {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker pull failed for ${image}`);
  console.log(`Pulled wiki MCP image: ${image}`);
}

// Calls wiki-manager tools through the managed runner, for agents that have no
// MCP tools in their session (for example after a host startup timeout). The
// runner is started in blocking mode (KB_LAZY_INIT=0), so it brings the container
// up or attaches to it first. Each call is { name, arguments, until?(result) }:
// `until` makes the client poll a tool that refreshes its answer in the background.
function callRunnerTools(targetRoot, calls, { timeoutMs = 240000 } = {}) {
  const runnerPath = RUNNER_PATH;
  if (!fs.existsSync(runnerPath)) {
    return Promise.reject(new Error(`MCP runner is missing: ${runnerPath}`));
  }
  return new Promise((resolve, reject) => {
    const child = require("child_process").spawn(process.execPath, [runnerPath], {
      cwd: targetRoot,
      env: { ...process.env, KB_LAZY_INIT: "0" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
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
    const timer = setTimeout(
      () => finish(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s. ${stderr.trim()}`.trim())),
      timeoutMs
    );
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
          pollStarted = Date.now();
          sendCall();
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
      if (!settled) finish(new Error(`MCP runner exited with ${code}. ${stderr.trim()}`.trim()));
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

// schema-report and search need the service but are not the managed session:
// a container they had to start is stopped again, so repeated or delegated runs
// never leave stray wiki containers behind.
async function withTransientService(targetRoot, action) {
  const containerName = deriveResourceNames(targetRoot, process.env).containerName;
  const alreadyRunning = inspectContainerImage(containerName).running;
  if (!alreadyRunning) {
    console.error(
      `wiki-kit: no wiki container is running for ${targetRoot}; starting a temporary one and stopping it when done.`
    );
  }
  try {
    return await action();
  } finally {
    if (!alreadyRunning) {
      try {
        runRunnerCommand(targetRoot, "stop");
      } catch (error) {
        console.warn(`wiki-kit: could not stop the temporary container ${containerName}: ${error.message}`);
      }
    }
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
  const [{ payload: report, settled }] = await withTransientService(targetRoot, () =>
    callRunnerTools(targetRoot, [
      {
        name: "wiki_schema_report",
        // The first answer is the last cached audit; poll until the refresh lands.
        until: (value) => value?.audit && value.audit.stale === false && value.audit.status === "idle",
      },
    ])
  );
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
  const [{ payload }] = await withTransientService(targetRoot, () =>
    callRunnerTools(targetRoot, [{ name: "wiki_search", arguments: args }])
  );
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  for (const item of payload.results || []) {
    const source = item.source || item.source_file || item.packet?.source || "unknown";
    console.log(`${source}  (score ${item.relevance_score ?? "?"})`);
    const text = item.abstract || item.packet?.summary || item.context || "";
    if (text) console.log(`  ${String(text).trim().replace(/\s+/g, " ").slice(0, 240)}`);
  }
  const diagnostics = payload.diagnostics || {};
  console.log(`${diagnostics.result_count ?? 0} result(s)${diagnostics.message ? `: ${diagnostics.message}` : ""}`);
}

function run(options) {
  if (!options.command || options.command === "help") {
    printUsage();
    return;
  }
  if (options.command === "mcp") {
    runMcpServer();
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
  runInstall(options);
}

Promise.resolve()
  .then(() => run(parseArgs(process.argv.slice(2))))
  .catch((err) => {
    console.error(`wiki-kit: ${err.message}`);
    process.exit(1);
  });
