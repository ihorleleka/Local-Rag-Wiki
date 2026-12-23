#!/usr/bin/env node

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const YAML = require("yaml");

// Settings of the developer's own wiki must not reach the processes under test.
for (const name of Object.keys(process.env)) if (/^(KB|WIKI_KIT)_/i.test(name)) delete process.env[name];
// install/update provision Docker by default; these installer tests must stay
// hermetic. Individual scenarios opt back in by overriding this variable.
process.env.WIKI_KIT_SKIP_DOCKER = "1";
// Fail closed: a child process that slips past a skip or a fake finds no daemon
// and names no volume a real wiki uses.
const NO_DOCKER_HOST = process.platform === "win32"
  ? "npipe:////./pipe/wiki-kit-docker-unavailable"
  : "unix:///tmp/wiki-kit-docker-unavailable.sock";
process.env.DOCKER_HOST = NO_DOCKER_HOST;
process.env.HF_CACHE_VOLUME = "wiki-kit-verify-hf-cache";

const ROOT = path.resolve(__dirname, "..");
fs.mkdirSync(path.join(ROOT, ".artifacts"), { recursive: true });
// Every run has its own scratch and temporary folder (wiki-kit keeps its locks there),
// so that parallel runs do not meet. Both go when the run ends.
const ARTIFACTS_ROOT = fs.mkdtempSync(path.join(ROOT, ".artifacts", "verify-"));
const TEMP_ROOT = path.join(ARTIFACTS_ROOT, "temp");
fs.mkdirSync(TEMP_ROOT);
for (const name of ["TEMP", "TMP", "TMPDIR"]) process.env[name] = TEMP_ROOT;
const COMMAND_TIMEOUT_MS = 120000;
const children = new Set();
process.on("exit", () => {
  for (const child of children) child.kill();
  try { fs.rmSync(ARTIFACTS_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
});
const PACKAGE_METADATA = require(path.join(ROOT, "package.json"));
const {
  DEFAULT_IMAGE,
  COMPATIBILITY,
  SERVICE_COMPATIBILITY,
  classifyCompatibility,
} = require(path.join(
  ROOT,
  "runtime", "wiki-manager-contract.js"
));

// Throws, so that `finally` blocks stop what a scenario started.
function fail(message) {
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
    timeout: COMMAND_TIMEOUT_MS,
    ...options,
  });

  if (result.status !== 0) {
    process.stdout.write(result.stdout || "");
    process.stderr.write(result.stderr || "");
    if (result.error) {
      console.error(result.error.message);
    }
    fail(`${command} ${args.join(" ")} exited with ${result.status}`);
  }

  return result;
}

function expectFailure(command, args, expectedMessage, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
    timeout: COMMAND_TIMEOUT_MS,
    ...options,
  });

  if (result.error || result.status === null) {
    fail(`${command} could not run: ${result.error?.message || result.signal}`);
  }
  if (result.status === 0) {
    fail(`${command} ${args.join(" ")} succeeded unexpectedly`);
  }

  const output = `${result.stdout || ""}${result.stderr || ""}`;
  assert(
    output.includes(expectedMessage),
    `${command} ${args.join(" ")} failed without expected message: ${expectedMessage}`
  );
}

function runNpm(args) {
  const npmCache = path.join(ROOT, ".artifacts", ".npm-cache");
  fs.mkdirSync(npmCache, { recursive: true });
  const options = {
    env: {
      ...process.env,
      npm_config_cache: npmCache,
    },
  };

  // Node cannot spawn npm.cmd without a shell, so on Windows run npm's own script,
  // which sits beside npm.cmd.
  let npmScript = process.env.npm_execpath;
  if (!npmScript && process.platform === "win32") {
    npmScript = [path.dirname(process.execPath), ...(process.env.PATH || "").split(path.delimiter)]
      .map((dir) => path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"))
      .find((file) => fs.existsSync(file));
    assert(npmScript, "npm was not found beside node or on PATH");
  }
  return npmScript ? run(process.execPath, [npmScript, ...args], options) : run("npm", args, options);
}

function prepareScratch(dir) {
  const relative = path.relative(ARTIFACTS_ROOT, path.resolve(dir));
  assert(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "scratch directory must be inside .artifacts");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file) {
  const content = fs.readFileSync(file, "utf8");
  let stripped = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    const next = content[index + 1];
    if (lineComment) {
      if (char === "\n" || char === "\r") {
        lineComment = false;
        stripped += char;
      }
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (!inString && char === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (!inString && char === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    stripped += char;
    if (escaped) escaped = false;
    else if (char === "\\") escaped = true;
    else if (char === '"') inString = !inString;
  }
  return JSON.parse(stripped.replace(/,\s*([}\]])/g, "$1"));
}

function assertRepositoryUniqueResourceNames() {
  const runnerPath = path.join(
    ROOT,
    "runtime", "run-wiki-manager.mcp.js"
  );
  const { deriveResourceNames, wikiMountMatches } = require(runnerPath);
  const wikiHere = path.join(ARTIFACTS_ROOT, "identity-a", "same-repo", "wiki");
  assert(wikiMountMatches(wikiHere, wikiHere), "matching wiki mount was reported as stale");
  assert(wikiMountMatches(`${wikiHere}${path.sep}`, wikiHere), "trailing separator caused a false stale mount");
  assert(wikiMountMatches(null, wikiHere), "container without wiki mount metadata must not be recreated");
  assert(
    !wikiMountMatches(path.join(ARTIFACTS_ROOT, "identity-b", "same-repo", "wiki"), wikiHere),
    "wiki mount pointing at a moved repository was not detected"
  );
  const desktopForm = wikiHere.replace(/^([a-zA-Z]):/, (_, drive) => `/run/desktop/mnt/host/${drive.toLowerCase()}`).replace(/\\/g, "/");
  assert(wikiMountMatches(desktopForm, wikiHere), "Docker Desktop VM path form was reported as a stale mount");
  const firstRoot = path.join(ARTIFACTS_ROOT, "identity-a", "same-repo");
  const secondRoot = path.join(ARTIFACTS_ROOT, "identity-b", "same-repo");
  fs.mkdirSync(firstRoot, { recursive: true });
  fs.mkdirSync(secondRoot, { recursive: true });

  const first = deriveResourceNames(firstRoot, {});
  const firstAgain = deriveResourceNames(firstRoot, {});
  const second = deriveResourceNames(secondRoot, {});

  assert(first.containerName === firstAgain.containerName, "container name is not stable for the same root");
  assert(first.kbVolume === firstAgain.kbVolume, "KB volume name is not stable for the same root");
  assert(first.containerName !== second.containerName, "same-basename roots share a container name");
  assert(first.kbVolume !== second.kbVolume, "same-basename roots share a KB volume name");
  assert(first.hfCacheVolume === "hf-cache", "default Hugging Face cache is not shared");
  assert(second.hfCacheVolume === "hf-cache", "Hugging Face cache differs between repositories");

  const overrides = deriveResourceNames(firstRoot, {
    KB_CONTAINER_NAME: "explicit-container",
    KB_VOLUME: "explicit-kb-volume",
    HF_CACHE_VOLUME: "explicit-hf-cache",
  });
  assert(overrides.containerName === "explicit-container", "KB_CONTAINER_NAME override was not preserved");
  assert(overrides.kbVolume === "explicit-kb-volume", "KB_VOLUME override was not preserved");
  assert(overrides.hfCacheVolume === "explicit-hf-cache", "HF_CACHE_VOLUME override was not preserved");
}

function assertCompatibilityClassification() {
  const current = COMPATIBILITY.currentServiceVersion;
  const currentSchema = SERVICE_COMPATIBILITY[current].indexSchemaVersion;
  const currentTool = SERVICE_COMPATIBILITY[current].minimumMcpToolContractVersion;
  assert(
    classifyCompatibility({ serviceVersion: current, indexSchemaVersion: currentSchema, mcpToolContractVersion: currentTool }) === "current",
    "current image metadata was not classified as current"
  );

  // Find an older supported version to assert "outdated"
  const outdatedVersion = Object.keys(SERVICE_COMPATIBILITY)
    .filter(v => v !== current)
    .sort()
    .pop();
  if (outdatedVersion) {
    const outdatedSchema = SERVICE_COMPATIBILITY[outdatedVersion].indexSchemaVersion;
    const outdatedTool = SERVICE_COMPATIBILITY[outdatedVersion].minimumMcpToolContractVersion;
    assert(
      classifyCompatibility({ serviceVersion: outdatedVersion, indexSchemaVersion: outdatedSchema, mcpToolContractVersion: outdatedTool }) === "outdated",
      "previous image metadata was not classified as outdated"
    );
  }

  assert(
    classifyCompatibility({ serviceVersion: current, indexSchemaVersion: 0, mcpToolContractVersion: currentTool }) === "incompatible",
    "mismatched schema metadata was not classified as incompatible"
  );
  assert(
    classifyCompatibility({ serviceVersion: "999.0.0", indexSchemaVersion: currentSchema, mcpToolContractVersion: currentTool }) === "incompatible",
    "unsupported image metadata was not classified as incompatible"
  );
}

function assertReleaseWorkflowImageRepository() {
  const separator = DEFAULT_IMAGE.lastIndexOf(":");
  assert(separator > 0, `DEFAULT_IMAGE is missing a tag: ${DEFAULT_IMAGE}`);
  const expectedRepository = DEFAULT_IMAGE.slice(0, separator);
  const dockerReleaseWorkflow = fs.readFileSync(
    path.join(ROOT, ".github", "workflows", "docker-release.yml"),
    "utf8"
  );
  const imageName = YAML.parse(dockerReleaseWorkflow).env?.IMAGE_NAME;
  assert(
    imageName === expectedRepository,
    `docker-release IMAGE_NAME must match pinned repository (${expectedRepository}), found ${imageName}`
  );
}

function verifyContracts() {
  assert(
    PACKAGE_METADATA.version === COMPATIBILITY.wikiKitVersion,
    "package.json version must match the shared wiki-kit/service release version"
  );
  assertCompatibilityClassification();
  assertReleaseWorkflowImageRepository();
  assertRepositoryUniqueResourceNames();
}

function verifyClaudeSettingsMerge() {
  const root = path.join(ARTIFACTS_ROOT, "verify-smoke-claude-settings");
  prepareScratch(root);
  fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
  const settingsPath = path.join(root, ".claude", "settings.json");
  fs.writeFileSync(
    settingsPath,
    '{\n  "model": "user-model",\n  "permissions": { "allow": ["Bash(npm test)"] },\n  "env": { "USER_VAR": "1" }\n}\n',
    "utf8"
  );
  run(process.execPath, [path.join(ROOT, "bin", "wiki-kit.js"), "install", root]);
  const merged = readJson(settingsPath);
  assert(merged.model === "user-model" && merged.permissions.allow[0] === "Bash(npm test)", "Claude settings merge lost user keys");
  assert(merged.env.USER_VAR === "1" && merged.env.MCP_TIMEOUT === "150000", "Claude settings merge did not add MCP_TIMEOUT beside user env");
  const first = fs.readFileSync(settingsPath, "utf8");
  run(process.execPath, [path.join(ROOT, "bin", "wiki-kit.js"), "update", root, "--force"]);
  assert(fs.readFileSync(settingsPath, "utf8") === first, "Claude settings merge is not idempotent");
  assert(
    run(process.execPath, [path.join(ROOT, "bin", "wiki-kit.js"), "status", root]).stdout.includes("0 changed, 0 missing"),
    "status does not report merged Claude settings as current"
  );

  // A timeout the user chose deliberately is never overwritten.
  fs.writeFileSync(settingsPath, '{ "env": { "MCP_TIMEOUT": "240000" } }\n', "utf8");
  run(process.execPath, [path.join(ROOT, "bin", "wiki-kit.js"), "update", root, "--force"]);
  assert(readJson(settingsPath).env.MCP_TIMEOUT === "240000", "installer overwrote a user-chosen MCP_TIMEOUT");

  // Malformed user settings must stop the install instead of being replaced.
  fs.writeFileSync(settingsPath, "{ not json", "utf8");
  expectFailure(process.execPath, [path.join(ROOT, "bin", "wiki-kit.js"), "update", root], "wiki-kit:");
  assert(fs.readFileSync(settingsPath, "utf8") === "{ not json", "malformed Claude settings were replaced");
}

function verifyDockerProvisioning() {
  const root = path.join(ARTIFACTS_ROOT, "verify-smoke-docker-provisioning");
  prepareScratch(root);
  const cli = path.join(ROOT, "bin", "wiki-kit.js");

  const skipped = run(process.execPath, [cli, "install", root, "--skip-docker"]);
  assert(skipped.stdout.includes("Skipped Docker setup"), "--skip-docker did not skip Docker provisioning");

  // An unreachable Docker daemon must never fail an install: files are already usable.
  const unreachable = run(process.execPath, [cli, "update", root], {
    env: { ...process.env, WIKI_KIT_SKIP_DOCKER: "" },
  });
  assert(
    unreachable.stderr.includes("Docker is not reachable") && unreachable.stderr.includes("wiki-kit start ."),
    "install did not warn with recovery steps when Docker is unreachable"
  );
}

const CLI = path.join(ROOT, "bin", "wiki-kit.js");
const MANAGED_BEGIN = "<!-- BEGIN WIKI-KIT MANAGED WIKI POLICY -->";
const MANAGED_END = "<!-- END WIKI-KIT MANAGED WIKI POLICY -->";
const EXPECTED_ARGS = ["-y", `${PACKAGE_METADATA.name}@${PACKAGE_METADATA.version}`, "mcp"];
const SKILL_FILES = ["SKILL.md", "references/authoring.md", "references/recovery.md"];

function wiki(args, options) {
  return run(process.execPath, [CLI, ...args], options);
}

function assertSkills(root) {
  for (const dir of [".agents/skills/wiki", ".claude/skills/wiki"]) {
    for (const file of SKILL_FILES) {
      const delivered = fs.readFileSync(path.join(root, dir, file));
      assert(delivered.equals(fs.readFileSync(path.join(ROOT, "skills", "wiki", file))), `${dir}/${file} differs from the packaged skill`);
    }
  }
  const skill = fs.readFileSync(path.join(root, ".agents/skills/wiki/SKILL.md"), "utf8");
  for (const match of skill.matchAll(/\[[^\]]+\]\(([^)]+\.md)(?:#[^)]*)?\)/g)) {
    assert(fs.existsSync(path.join(root, ".agents/skills/wiki", match[1])), `wiki skill references missing file: ${match[1]}`);
  }
}

function assertEntries(root) {
  const claude = readJson(path.join(root, ".mcp.json")).mcpServers["wiki-manager"];
  assert(claude.command === "npx" && JSON.stringify(claude.args) === JSON.stringify(EXPECTED_ARGS), ".mcp.json wiki-manager entry is not the npx launcher");
  const vscode = readJson(path.join(root, ".vscode", "mcp.json")).servers["wiki-manager"];
  assert(vscode.type === "stdio" && vscode.command === "npx" && JSON.stringify(vscode.args) === JSON.stringify(EXPECTED_ARGS), ".vscode/mcp.json entry is not the npx launcher");
  assert(vscode.cwd === "${workspaceFolder}", "VS Code entry must set cwd to the workspace");
  assert(readJson(path.join(root, ".claude", "settings.json")).env?.MCP_TIMEOUT === "150000", "Claude Code MCP_TIMEOUT was not set");
}

function assertNoLegacy(root) {
  for (const file of [
    ".agents/run-wiki-manager.mcp.js", ".agents/wiki-manager-contract.js", ".agents/wiki-manager-manifest.js",
    ".agents/.wiki-kit-install.json", ".agents/update-wiki-kit.cmd", ".agents/update-wiki-kit.sh",
    ".agents/package.json", ".dsh/.dsh-mcp-client.js", ".dsh/mcp.servers.yml",
  ]) assert(!fs.existsSync(path.join(root, file)), `legacy file remains: ${file}`);
}

function verifyFreshInstall() {
  const root = path.join(ARTIFACTS_ROOT, "verify-smoke-default");
  prepareScratch(root);
  const output = wiki(["install", root]).stdout;
  assert(output.includes("Skipped Docker setup"), "install did not honour WIKI_KIT_SKIP_DOCKER");
  assertSkills(root);
  assertEntries(root);
  assertNoLegacy(root);
  for (const absent of ["AGENTS.md", "CLAUDE.md", ".gitattributes", "wiki", ".dsh", "opencode.jsonc", ".codex"]) {
    assert(!fs.existsSync(path.join(root, absent)), `a fresh install must not create ${absent}`);
  }
  assert(!fs.existsSync(path.join(root, ".claude", "settings.local.json")), "fresh install must not create Claude local settings");
  const status = wiki(["status", root]).stdout;
  assert(status.includes(`Package: ${PACKAGE_METADATA.name}@${PACKAGE_METADATA.version}`), "status did not report the package");
  assert(status.includes(`Configured image: ${DEFAULT_IMAGE}`), "status did not report the pinned image");
  assert(status.includes("MCP configs: 2 current, 0 changed, 0 missing, 0 invalid"), `status did not report current MCP configs: ${status}`);
  assert(status.includes("Older-version files: none"), "status reported older-version files on a fresh install");

  // Accepted for old update wrappers.
  wiki(["update", root, "--force", "--agents-dir", ".agents"]);
  assertSkills(root);
  const first = fs.readFileSync(path.join(root, ".mcp.json"), "utf8");
  wiki(["update", root]);
  assert(fs.readFileSync(path.join(root, ".mcp.json"), "utf8") === first, "repeated update was not idempotent");

  const fakeDockerPath = path.join(ARTIFACTS_ROOT, "fake-docker-cli", "docker.js");
  fs.mkdirSync(path.dirname(fakeDockerPath), { recursive: true });
  fs.writeFileSync(
    fakeDockerPath,
    'if (process.argv[2] === "--version") { console.log("Docker version fake"); process.exit(0); } process.exit(1);\n',
    "utf8"
  );
  expectFailure(
    process.execPath,
    [CLI, "doctor", root, "--live"],
    "[fail] Docker daemon is reachable",
    {
      env: {
        ...process.env,
        WIKI_KIT_DOCKER_COMMAND: process.execPath,
        WIKI_KIT_DOCKER_PREFIX_ARGS: JSON.stringify([fakeDockerPath]),
      },
    }
  );
}

function verifyMergedInstall() {
  const root = path.join(ARTIFACTS_ROOT, "verify-smoke-merge");
  prepareScratch(root);
  fs.mkdirSync(path.join(root, ".agents", "skills", "custom"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agents", "skills", "custom", "SKILL.md"), "# Custom\n", "utf8");
  fs.mkdirSync(path.join(root, ".claude", "skills", "custom"), { recursive: true });
  fs.writeFileSync(path.join(root, ".claude", "skills", "custom", "SKILL.md"), "# Custom Claude\n", "utf8");
  fs.mkdirSync(path.join(root, ".vscode"), { recursive: true });
  fs.mkdirSync(path.join(root, ".codex"), { recursive: true });
  const userAgents = "# Existing repository instructions\n\n## Knowledge Scope\n\nLocal colliding Knowledge Scope content.\n";
  const userClaude = "# Existing Claude instructions\r\n\r\nLocal Claude content.\r\n";
  fs.writeFileSync(path.join(root, "AGENTS.md"), userAgents, "utf8");
  fs.writeFileSync(path.join(root, "CLAUDE.md"), userClaude, "utf8");
  fs.writeFileSync(
    path.join(root, ".mcp.json"),
    `${JSON.stringify({
      userOwned: "keep",
      mcpServers: {
        "other-wiki-kit": { command: "node", args: ["other.js"] },
        "wiki-manager": { command: "outdated", args: ["old-runner.js"] },
      },
    }, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, ".vscode", "mcp.json"),
    '{\n  "servers": {\n    // Keep this user server\n    "other-wiki-kit": { "command": "node", "args": ["other.js"] },\n    "wiki-manager": { "command": "node", "args": ["${workspaceFolder}/.agents/run-wiki-manager.mcp.js"] },\n  },\n}\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, ".vscode", "settings.json"),
    '{\n  // User-owned setting\n  "editor.wordWrap": "on",\n  "chat.mcp.autostart": "never",\n}\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "opencode.jsonc"),
    '{\n  // Existing config\n  "mcp": {\n    "other-wiki-kit": { "type": "local", "command": ["node", "other.js"] },\n    "wiki-manager": { "type": "local", "command": ["node", ".agents/run-wiki-manager.mcp.js"] },\n  },\n  "instructions": ["OTHER.md", "AGENTS.md"],\n}\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, ".codex", "config.toml"),
    '[mcp_servers.other-wiki-kit]\ncommand = "node"\nargs = ["other.js"]\n\n[mcp_servers.wiki-manager]\ncommand = "node"\nargs = [".agents/run-wiki-manager.mcp.js"]\n',
    "utf8"
  );
  const localSettings = path.join(root, ".claude", "settings.local.json");
  fs.writeFileSync(localSettings, `${JSON.stringify({ permissions: { allow: ["Bash(node user-script.js)"] } }, null, 2)}\n`, "utf8");
  const originalLocal = fs.readFileSync(localSettings);

  wiki(["install", root]);
  assertSkills(root);
  assertEntries(root);
  const mcp = readJson(path.join(root, ".mcp.json"));
  assert(mcp.userOwned === "keep" && mcp.mcpServers["other-wiki-kit"]?.args?.[0] === "other.js", "unrelated .mcp.json content was not preserved");
  const vscodeText = fs.readFileSync(path.join(root, ".vscode", "mcp.json"), "utf8");
  assert(vscodeText.includes("// Keep this user server") && readJson(path.join(root, ".vscode", "mcp.json")).servers["other-wiki-kit"], "VS Code user server or comment was lost");
  const settingsText = fs.readFileSync(path.join(root, ".vscode", "settings.json"), "utf8");
  assert(settingsText.includes("// User-owned setting") && readJson(path.join(root, ".vscode", "settings.json"))["editor.wordWrap"] === "on", "VS Code user settings were not preserved");
  const opencode = readJson(path.join(root, "opencode.jsonc"));
  assert(opencode.mcp["other-wiki-kit"], "existing opencode server was not preserved");
  assert(JSON.stringify(opencode.mcp["wiki-manager"].command) === JSON.stringify(["npx", ...EXPECTED_ARGS]), "existing opencode entry was not refreshed");
  assert(JSON.stringify(opencode.instructions) === JSON.stringify(["OTHER.md"]), "opencode AGENTS.md instruction was not retired beside user entries");
  assert(fs.readFileSync(path.join(root, "opencode.jsonc"), "utf8").includes("// Existing config"), "opencode comment was lost");
  const codex = fs.readFileSync(path.join(root, ".codex", "config.toml"), "utf8");
  assert(codex.includes("[mcp_servers.other-wiki-kit]") && codex.includes('args = ["-y"'), "Codex entry was not refreshed with user server kept");
  assert(!codex.includes("run-wiki-manager"), "Codex entry still references the old runner");
  assert(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8") === userAgents, "user AGENTS.md was modified");
  assert(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8") === userClaude, "user CLAUDE.md was modified");
  assert(fs.readFileSync(path.join(root, ".agents", "skills", "custom", "SKILL.md"), "utf8") === "# Custom\n", "custom skill was overwritten");
  assert(fs.readFileSync(path.join(root, ".claude", "skills", "custom", "SKILL.md"), "utf8") === "# Custom Claude\n", "custom Claude skill was overwritten");
  assert(fs.readFileSync(localSettings).equals(originalLocal), "Claude local settings changed");

  const files = [".mcp.json", ".vscode/mcp.json", ".vscode/settings.json", "opencode.jsonc", ".codex/config.toml", ".claude/settings.json"];
  const first = new Map(files.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]));
  wiki(["update", root]);
  for (const file of files) assert(fs.readFileSync(path.join(root, file), "utf8") === first.get(file), `repeated update was not idempotent for ${file}`);
  const status = wiki(["status", root]).stdout;
  assert(status.includes("MCP configs: 4 current, 0 changed, 0 missing, 0 invalid"), `merged configs were not reported current: ${status}`);
}

function verifySkipRoot() {
  const root = path.join(ARTIFACTS_ROOT, "verify-smoke-skip-root");
  prepareScratch(root);
  fs.writeFileSync(path.join(root, "AGENTS.md"), `${MANAGED_BEGIN}\nold\n${MANAGED_END}\n`, "utf8");
  wiki(["install", root, "--skip-root"]);
  assertSkills(root);
  for (const absent of [".mcp.json", ".vscode", ".claude/settings.json"]) {
    assert(!fs.existsSync(path.join(root, absent)), `--skip-root must not write ${absent}`);
  }
  assert(fs.existsSync(path.join(root, "AGENTS.md")), "--skip-root must not retire AGENTS.md");
}

function verifyDiagnostics() {
  const root = path.join(ARTIFACTS_ROOT, "verify-smoke-diagnostics");
  prepareScratch(root);
  wiki(["install", root]);
  const mcpPath = path.join(root, ".mcp.json");

  const stale = readJson(mcpPath);
  stale.mcpServers["wiki-manager"].args = ["-y", "@ihorleleka/wiki-kit@0.0.1", "mcp"];
  fs.writeFileSync(mcpPath, JSON.stringify(stale), "utf8");
  assert(wiki(["status", root]).stdout.includes("is pinned to @ihorleleka/wiki-kit@0.0.1"), "status did not flag a stale pinned version");
  expectFailure(process.execPath, [CLI, "doctor", root], "[fail] managed wiki-manager entries are current");
  wiki(["update", root]);
  assertEntries(root);

  delete stale.mcpServers["wiki-manager"];
  fs.writeFileSync(mcpPath, JSON.stringify(stale), "utf8");
  assert(wiki(["status", root]).stdout.includes("MCP configs without a wiki-manager entry: .mcp.json"), "status did not diagnose a missing entry");

  fs.writeFileSync(mcpPath, "{ invalid root MCP\r\n", "utf8");
  const invalid = fs.readFileSync(mcpPath);
  assert(wiki(["status", root]).stdout.includes(".mcp.json: unreadable or invalid"), "status did not report an invalid .mcp.json");
  expectFailure(process.execPath, [CLI, "update", root], "wiki-kit:");
  assert(fs.readFileSync(mcpPath).equals(invalid), "update overwrote a malformed .mcp.json");

  fs.rmSync(path.join(root, ".agents", "skills", "wiki", "SKILL.md"));
  assert(wiki(["status", root]).stdout.includes("Wiki skill (.agents/skills/wiki): missing"), "status did not report a missing skill");
}

const LEGACY_AGENTS_BLOCK = `${MANAGED_BEGIN}\n## Project Knowledge\n\n\`wiki/\` holds the project's contracts.\n${MANAGED_END}\n`;
// Lines every released version of these files had.
const SHIPPED = {
  "run-wiki-manager.mcp.js": "#!/usr/bin/env node\n// Docker image (and tag) that provides the kb-service MCP knowledge service.\n",
  "wiki-manager-contract.js": "// Single source of truth for the shared release version. Both kb-service and\n// wiki-kit ride the same Git tag\n",
  "wiki-manager-manifest.js": "// Static MCP manifest for the wiki-manager stdio runner. The runner answers\n",
  "update-wiki-kit.cmd": "@echo off\r\nnode -e \"const marker=path.resolve(process.argv[1],'.wiki-kit-install.json');\"\r\n",
  "update-wiki-kit.sh": "#!/usr/bin/env sh\nnode -e \"const marker=path.resolve(process.argv[1],'.wiki-kit-install.json');\"\n",
  "package.json": '{\n  "private": true,\n  "type": "commonjs"\n}\n',
  "README.md": "# Wiki Kit\n\nThis directory is the managed local runner payload for the repository wiki.\n",
  ".wiki-kit-install.json": JSON.stringify({ packageName: "@ihorleleka/wiki-kit", defaultImage: "ihorleleka/project-rag-wiki:0.0.1" }),
  "integrations/local-rag-wiki.integration.json": '{ "schemaVersion": 1, "id": "local-rag-wiki", "version": "0.1.0" }\n',
  "plugins/marketplace.json": '{ "name": "local-rag-wiki", "plugins": [{ "name": "wiki-kit" }] }\n',
};
const SHIPPED_SKILL = "---\nname: wiki\ndescription: Use when the user mentions wiki, knowledge base, packets, schema reports, or wiki_* tools.\n---\n# old skill\n";
const LEGACY_CLAUDE_BLOCK = `${MANAGED_BEGIN}\n@AGENTS.md\n${MANAGED_END}\n`;

function writeLegacyInstall(root, agentsDir) {
  const dir = path.join(root, agentsDir);
  writeFiles(dir, { ...SHIPPED, "skills/wiki/SKILL.md": SHIPPED_SKILL });
  fs.mkdirSync(path.join(root, ".dsh"), { recursive: true });
  fs.writeFileSync(path.join(dir, "mine.txt"), "user file\n");
  fs.writeFileSync(path.join(root, ".dsh", ".dsh-mcp-client.js"), "// Workspace-delivered fork of @deepseek-ai/dsh-mcp-client 0.1.1-rc.2.\n");
  fs.writeFileSync(path.join(root, ".dsh", "README.md"), "# DeepSeek Harness integration\n\nThese files connect DeepSeek Harness to this repository's wiki service.\n");
  fs.writeFileSync(path.join(root, ".dsh", "package.json"), '{\n  "private": true,\n  "type": "module"\n}\n');
  fs.writeFileSync(path.join(root, ".dsh", "mcp.servers.yml"), `servers:\n  wiki-manager:\n    transport: stdio\n    command: node\n    args: ["${agentsDir}/run-wiki-manager.mcp.js"]\n`);
  fs.writeFileSync(path.join(root, ".gitattributes"), "*.png binary\n# BEGIN WIKI-KIT MANAGED LINE ENDINGS\nwiki/**/*.md text eol=lf\n# END WIKI-KIT MANAGED LINE ENDINGS\n");
}

function verifyLegacyMigration() {
  for (const agentsDir of [".agents", "wiki-kit-agent"]) {
    const root = path.join(ARTIFACTS_ROOT, `verify-smoke-legacy-${agentsDir.replace(/\W/g, "")}`);
    prepareScratch(root);
    writeLegacyInstall(root, agentsDir);
    fs.writeFileSync(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { "wiki-manager": { command: "node", args: [`${agentsDir}/run-wiki-manager.mcp.js`] } } }), "utf8");
    fs.writeFileSync(path.join(root, "AGENTS.md"), LEGACY_AGENTS_BLOCK, "utf8");
    fs.writeFileSync(path.join(root, "CLAUDE.md"), LEGACY_CLAUDE_BLOCK, "utf8");
    wiki(["update", root, "--agents-dir", agentsDir, "--force"]);
    assertNoLegacy(root);
    for (const gone of ["README.md", "integrations", "plugins", ".wiki-kit-install.json", "update-wiki-kit.cmd"]) {
      assert(!fs.existsSync(path.join(root, agentsDir, gone)), `legacy ${agentsDir}/${gone} remains`);
    }
    assert(fs.readFileSync(path.join(root, agentsDir, "mine.txt"), "utf8") === "user file\n", "a user file beside the legacy payload was removed");
    assert(!fs.existsSync(path.join(root, ".dsh")), "the emptied .dsh directory remains");
    assert(!fs.existsSync(path.join(root, "AGENTS.md")) && !fs.existsSync(path.join(root, "CLAUDE.md")), "managed-only AGENTS.md/CLAUDE.md were not deleted");
    assert(fs.readFileSync(path.join(root, ".gitattributes"), "utf8") === "*.png binary\n", ".gitattributes managed block was not removed cleanly");
    assertEntries(root);
    assertSkills(root);
  }

  // User text around the managed block survives, in CRLF files too.
  const mixed = path.join(ARTIFACTS_ROOT, "verify-smoke-retire-mixed");
  prepareScratch(mixed);
  fs.writeFileSync(path.join(mixed, "AGENTS.md"), `# Existing local instructions\r\n\r\n${LEGACY_AGENTS_BLOCK.replace(/\n/g, "\r\n")}\r\n# More local instructions\r\n`, "utf8");
  fs.writeFileSync(path.join(mixed, "CLAUDE.md"), `# Mine\n\n${LEGACY_CLAUDE_BLOCK}`, "utf8");
  wiki(["install", mixed]);
  const agents = fs.readFileSync(path.join(mixed, "AGENTS.md"), "utf8");
  assert(!agents.includes("WIKI-KIT"), "managed markers were left in AGENTS.md");
  assert(agents.includes("# Existing local instructions") && agents.includes("# More local instructions"), "retiring the policy removed user instructions");
  assert(fs.readFileSync(path.join(mixed, "CLAUDE.md"), "utf8").trim() === "# Mine", "CLAUDE.md user content was not preserved exactly");
  wiki(["update", mixed]);
  assert(fs.readFileSync(path.join(mixed, "AGENTS.md"), "utf8") === agents, "retiring the policy is not idempotent");

  // Unmarked user text that merely resembles the old policy is never touched.
  const unmarked = path.join(ARTIFACTS_ROOT, "verify-smoke-retire-unmarked");
  prepareScratch(unmarked);
  const unmarkedPolicy = "# Mine\n\nThis is my own policy about `wiki/`.\n";
  fs.writeFileSync(path.join(unmarked, "AGENTS.md"), unmarkedPolicy, "utf8");
  wiki(["install", unmarked]);
  assert(fs.readFileSync(path.join(unmarked, "AGENTS.md"), "utf8") === unmarkedPolicy, "unmarked user AGENTS.md was modified");

  // Oldest installs wrote an unmarked "Knowledge Governance" section.
  const oldest = path.join(ARTIFACTS_ROOT, "verify-smoke-legacy-agents");
  prepareScratch(oldest);
  fs.writeFileSync(
    path.join(oldest, "AGENTS.md"),
    "# Existing local instructions\n\n## Knowledge Governance\n\nThis repository uses `$wiki` as the governed project knowledge workflow.\n\nKeep responses concise by default: changed files, verification, and decision-changing context.\n\n# More local instructions\n",
    "utf8"
  );
  wiki(["install", oldest]);
  const oldestAgents = fs.readFileSync(path.join(oldest, "AGENTS.md"), "utf8");
  assert(!oldestAgents.includes("Knowledge Governance"), "legacy unmarked policy was not retired");
  assert(oldestAgents.includes("# Existing local instructions") && oldestAgents.includes("# More local instructions"), "legacy retirement removed user instructions");
}

function verifyMcpCommand() {
  const root = path.join(ARTIFACTS_ROOT, "verify-smoke-mcp-command");
  prepareScratch(root);
  const messages = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "lazy-verifier", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wiki_tree", arguments: {} } },
  ];
  const started = Date.now();
  const result = spawnSync(process.execPath, [CLI, "mcp"], {
    cwd: root,
    env: {
      ...process.env,
      KB_DOCKER_DAEMON_TIMEOUT_MS: "15000", // a refusal takes seconds on a busy machine
      KB_WARMUP_TIMEOUT_MS: "20000",
    },
    input: `${messages.map(message => JSON.stringify(message)).join("\n")}\n`,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
    timeout: 60000,
  });
  assert(result.status === 0, `wiki-kit mcp exited with ${result.status}: ${result.stderr}`);
  const replies = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  const byId = new Map(replies.map(reply => [reply.id, reply]));
  assert(byId.get(1)?.result?.serverInfo, "wiki-kit mcp did not answer initialize without Docker");
  const names = byId.get(2)?.result?.tools?.map(tool => tool.name) || [];
  for (const required of COMPATIBILITY.requiredTools) assert(names.includes(required), `tools/list without Docker is missing ${required}`);
  const call = byId.get(3)?.result;
  assert(call?.isError === true, "tool call without Docker did not return a tool error");
  const text = call.content?.[0]?.text || "";
  assert(/could not start/.test(text) && /Docker Desktop's Linux engine is unavailable/.test(text), `tool error did not explain the Docker failure: ${text}`);
  assert(/npx -y @ihorleleka\/wiki-kit@\d+\.\d+\.\d+ start \./.test(text), "tool error did not give the recovery command");
  assert(Date.now() - started < 30000, "runner did not answer promptly");
  assert(!fs.existsSync(path.join(root, "wiki")), "a Docker-less start must not create wiki/");
}

function verifyCliCommands() {
  expectFailure(process.execPath, [CLI, "search", "."], "search takes a target and a query");
  expectFailure(process.execPath, [CLI, "search", ".", "q", "--top-k", "0"], "--top-k must be a positive integer");
  expectFailure(process.execPath, [CLI, "search", ".", "q", "--depth", "full"], "--depth must be abstract or packet");
  expectFailure(process.execPath, [CLI, "install", path.join(ARTIFACTS_ROOT, "does-not-exist")], "Target directory does not exist");
  expectFailure(process.execPath, [CLI, "status", ".", "other"], "status takes one target");
  assert(wiki(["--version"]).stdout.trim() === PACKAGE_METADATA.version, "--version did not print the version");

  const repository = path.join(ARTIFACTS_ROOT, "verify-smoke-root-hint");
  prepareScratch(repository);
  fs.mkdirSync(path.join(repository, ".git"));
  fs.mkdirSync(path.join(repository, "src"));
  assert(wiki(["status", path.join(repository, "src")]).stderr.includes(`inside the repository ${repository}`), "a subfolder target gave no hint about the repository root");
  assert(wiki(["status", repository]).stderr === "", "a repository root must not produce a hint");
}

function verifyPublishedPackage() {
  const inventory = JSON.parse(runNpm(["pack", "--dry-run", "--json"]).stdout);
  // npm versions emit either an array or an object keyed by package name.
  const packed = Array.isArray(inventory) ? inventory[0] : inventory[PACKAGE_METADATA.name];
  assert(Array.isArray(packed?.files), "npm pack did not return a package file inventory");
  const files = new Set(packed.files.map(file => file.path));
  const manifest = PACKAGE_METADATA;
  const patch = YAML.parse(fs.readFileSync(path.join(ROOT, manifest.dsh.bundle.patch), "utf8"));
  assert(patch.some(operation => operation.insert?.some(plugin => plugin.name === `${manifest.name}/dsh`)), "DSH bundle patch does not reference the public lifecycle export");
  const entries = [
    ...Object.values(manifest.bin),
    manifest.main,
    ...Object.values(manifest.exports),
    manifest.dsh.bundle.patch,
    "apm.yml",
    "runtime/run-wiki-manager.mcp.js",
    "runtime/wiki-manager-contract.js",
    "runtime/wiki-manager-manifest.js",
    "skills/wiki/SKILL.md",
    "skills/wiki/references/authoring.md",
    "skills/wiki/references/recovery.md",
    "skills/wiki/agents/openai.yaml",
  ];
  for (const entry of entries) {
    assert(files.has(entry.replace(/^\.\//, "")), `published package is missing ${entry}`);
  }
  for (const path of files) {
    assert(!/^(templates|config)\//.test(path) && !/(^|\/)(AGENTS|CLAUDE)\.md$/.test(path), `published package must not ship ${path}`);
  }
  assert(!manifest.dependencies || Object.keys(manifest.dependencies).length === 0, "the runner and installer must stay dependency-free so npx starts fast");

  // APM layout: skills/<name>/SKILL.md plus one MCP definition that tracks the release.
  const apm = YAML.parse(fs.readFileSync(path.join(ROOT, "apm.yml"), "utf8"));
  assert(apm.version === manifest.version, "apm.yml version differs from package.json");
  const apmServer = apm.dependencies?.mcp?.find(server => server.name === "wiki-manager");
  assert(apmServer?.command === "npx" && JSON.stringify(apmServer.args) === JSON.stringify(EXPECTED_ARGS), "apm.yml wiki-manager entry must be the pinned npx launcher");
  const skill = fs.readFileSync(path.join(ROOT, "skills", "wiki", "SKILL.md"), "utf8");
  const skillMeta = YAML.parse(skill.match(/^---\r?\n([\s\S]*?)\r?\n---/)[1]);
  assert(skillMeta.name === "wiki", "skills/wiki/SKILL.md frontmatter name must match its folder for APM");
}

// Installs with `args`, then updates twice: the first run must produce exactly
// `expected` and the following runs must not change a byte.
function assertExactEdits(name, files, expected, args = ["update"]) {
  const root = path.join(ARTIFACTS_ROOT, `verify-exact-${name}`);
  prepareScratch(root);
  writeFiles(root, files);
  for (const command of [args, ["update"], ["update"]]) {
    wiki([command[0], root, ...command.slice(1)]);
    for (const [file, content] of Object.entries(expected)) {
      const target = path.join(root, file);
      if (content === null) {
        assert(!fs.existsSync(target), `${name}: ${file} should have been deleted`);
        continue;
      }
      assert(fs.existsSync(target), `${name}: ${file} is missing`);
      const actual = fs.readFileSync(target);
      assert(actual.equals(Buffer.from(content)), `${name}: ${file} is not byte-exact after ${command[0]}:\n${JSON.stringify(actual.toString("latin1"))}\nexpected\n${JSON.stringify(Buffer.from(content).toString("latin1"))}`);
    }
  }
  return root;
}

function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

const OLD_SPEC = `${PACKAGE_METADATA.name}@0.0.1`;
const SPEC = EXPECTED_ARGS[1];
const refreshed = (text) => text.replace(OLD_SPEC, SPEC);

function verifyExactJsonEdits() {
  // Only the pinned version changes; env, timeouts, comments, tabs, CRLF and the BOM stay.
  const mcp = `\uFEFF{\r\n\t"mcpServers": {\r\n\t\t// mine\r\n\t\t"wiki-manager": {\r\n\t\t\t"env": { "KB_VOLUME": "v" }, /* keep */\r\n\t\t\t"command": "npx",\r\n\t\t\t"timeout": 5,\r\n\t\t\t"args": [\r\n\t\t\t\t"-y", // yes\r\n\t\t\t\t"${OLD_SPEC}",\r\n\t\t\t\t"mcp"\r\n\t\t\t]\r\n\t\t},\r\n\t\t"b": { "url": "http://x/,}" },\r\n\t},\r\n}`;
  const opencode = `{\n  "mcp": {\n    "wiki-manager": { "type": "local", "enabled": false, "command": ["npx", "-y", "${OLD_SPEC}", "mcp"], "environment": { "KB_TOP_K": "3" }, "timeout": 9 }\n  },\n  "instructions": ["AGENTS.md", "B.md"]\n}\n\n`;
  const opencodeV2 = `{ "mcp": { "servers": { "wiki-manager": { "type": "local", "command": ["npx", "-y", "${OLD_SPEC}", "mcp"], "disabled": true } } } }`;
  const vscode = `{\n  "servers": {\n    "wiki-manager": {\n      "type": "stdio",\n      "command": "npx",\n      "args": ["-y", "${OLD_SPEC}", "mcp"],\n      "cwd": "\${workspaceFolder}",\n      "envFile": ".env"\n    }\n  }\n}\n`;
  assertExactEdits("json-refresh", { ".mcp.json": mcp, "opencode.json": opencode, "opencode.jsonc": opencodeV2, ".vscode/mcp.json": vscode },
    { ".mcp.json": refreshed(mcp), "opencode.json": refreshed(opencode), "opencode.jsonc": refreshed(opencodeV2), ".vscode/mcp.json": refreshed(vscode) });

  // Inserted keys follow the file's own indentation, line endings and commas.
  const entry = (indent, unit, eol) => [
    `"wiki-manager": {`, `${unit}"command": "npx",`, `${unit}"args": [`, `${unit}${unit}"-y",`, `${unit}${unit}"${SPEC}",`, `${unit}${unit}"mcp"`, `${unit}]`, "}",
  ].map((line) => indent + line).join(eol);
  assertExactEdits("json-insert", {
    ".mcp.json": '{\r\n\t"mcpServers": {\r\n\t\t"a": { "command": "x" } // one, two,\r\n\t\t// "old": { "command": "y" },\r\n\t}\r\n}\r\n',
    ".vscode/settings.json": '{ "chat.mcp.autostart": "never", "chat.mcp.discovery.enabled": { "claude-desktop": false } }',
    ".claude/settings.json": '{\n    "env": {\n        "A": "1",\n    },\n}\n',
  }, {
    ".mcp.json": `{\r\n\t"mcpServers": {\r\n\t\t"a": { "command": "x" }, // one, two,\r\n\t\t// "old": { "command": "y" },\r\n${entry("\t\t", "\t", "\r\n")}\r\n\t}\r\n}\r\n`,
    ".vscode/settings.json": '{ "chat.mcp.autostart": "never", "chat.mcp.discovery.enabled": { "claude-desktop": false } }',
    ".claude/settings.json": '{\n    "env": {\n        "A": "1",\n        "MCP_TIMEOUT": "150000"\n    },\n}\n',
  }, ["install"]);
  assertExactEdits("json-fresh", { ".mcp.json": "", ".claude/settings.json": "{}" }, {
    ".mcp.json": `{\n  "mcpServers": {\n${entry("    ", "  ", "\n")}\n  }\n}\n`,
    ".vscode/settings.json": '{\n  "chat.mcp.autostart": "newAndOutdated"\n}\n',
    ".claude/settings.json": '{\n  "env": {\n    "MCP_TIMEOUT": "150000"\n  }\n}',
  }, ["install"]);
  const single = '{"mcpServers":{"a":{"command":"x"}}}';
  const root = assertExactEdits("json-single-line", { ".mcp.json": single }, {}, ["install"]);
  const text = fs.readFileSync(path.join(root, ".mcp.json"), "utf8");
  assert(JSON.parse(text).mcpServers["wiki-manager"] && text.startsWith(single.slice(0, -2)), "single-line .mcp.json was not extended in place");
}

function verifyExactTomlEdits() {
  // Everything after, inside and around the wiki-manager tables survives.
  const codex = `\uFEFFmodel = "gpt" # why\r\nnotes = """\r\n[mcp_servers.wiki-manager]\r\ncommand = "decoy"\r\n"""\r\n\r\n[mcp_servers."wiki-manager"] # mine\r\n  command = "npx" # run\r\n  args = [\r\n    "-y", # yes ]\r\n    '${OLD_SPEC}',\r\n    "mcp",\r\n  ]\r\n  enabled = false\r\n  startup_timeout_sec = 20\r\n  tool_timeout_sec = 300\r\n  default_tools_approval_mode = "prompt"\r\n  enabled_tools = ["wiki_search"]\r\n[mcp_servers.wiki-manager.env]\r\nKB_VOLUME = "v"\r\n[mcp_servers.wiki-manager.tools.wiki_write]\r\napproval_mode = "prompt"\r\n\r\n# My profile\r\n[profiles.fast] # comment\r\nmodel = 'mini'\r\nsince = 2026-12-22 10:00:00\r\n\r\n[[hooks.items]]\r\ncommand = "important"\r\n\r\n\r\n`;
  assertExactEdits("toml-refresh", { ".codex/config.toml": codex }, { ".codex/config.toml": codex.replace(`'${OLD_SPEC}'`, JSON.stringify(SPEC)) });

  const args = EXPECTED_ARGS.map((arg) => JSON.stringify(arg)).join(", ");
  // Oldest generated entry: only the launcher is swapped and missing timeouts added; no approval is written.
  const legacy = '[mcp_servers.wiki-manager]\ncommand = "node"\nargs = [".agents/run-wiki-manager.mcp.js"]\n[[arr]]\nx = 1';
  assertExactEdits("toml-legacy", { ".codex/config.toml": legacy }, {
    ".codex/config.toml": `[mcp_servers.wiki-manager]\ncommand = "npx"\nargs = [${args}]\nstartup_timeout_sec = 150.0\ntool_timeout_sec = 120.0\n[[arr]]\nx = 1`,
  });
  assertExactEdits("toml-inline", { ".codex/config.toml": 'mcp_servers.a.command = "x"\nmcp_servers.wiki-manager = { command = "node", args = ["old"], env = { A = "1" } } # c\n' }, {
    ".codex/config.toml": `mcp_servers.a.command = "x"\nmcp_servers.wiki-manager = { command = "npx", args = [${args}], env = { A = "1" }, startup_timeout_sec = 150.0, tool_timeout_sec = 120.0 } # c\n`,
  });
  assertExactEdits("toml-dotted", { ".codex/config.toml": '[mcp_servers]\nwiki-manager.command = "node"\nwiki-manager.args = ["old"]\nother.command = "x"\n' }, {
    ".codex/config.toml": `[mcp_servers]\nwiki-manager.command = "npx"\nwiki-manager.args = [${args}]\nwiki-manager.startup_timeout_sec = 150.0\nwiki-manager.tool_timeout_sec = 120.0\nother.command = "x"\n`,
  });
  const unrelated = '[mcp_servers.other]\ncommand="k"\n\n\n';
  assertExactEdits("toml-unrelated", { ".codex/config.toml": unrelated }, { ".codex/config.toml": unrelated });
}

function snapshotTree(root) {
  const files = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isSymbolicLink()) files[path.relative(root, full).replace(/\\/g, "/")] = `-> ${fs.readlinkSync(full)}`;
      else files[path.relative(root, full).replace(/\\/g, "/")] = fs.readFileSync(full).toString("latin1");
    }
  };
  walk(root);
  return JSON.stringify(files);
}

// One unusable config stops the install before anything is written, and is named.
function verifyInvalidConfigsStopEarly() {
  const cases = {
    ".mcp.json": ["{ bad", "[]", '{"mcpServers": ["x"]}', Buffer.from('{"a":"\xe9"}', "latin1"), '{"a":1,,}'],
    ".vscode/mcp.json": ["{ bad"],
    ".vscode/settings.json": ["{ bad"],
    ".claude/settings.json": ["{ bad", '{"env":"text"}'],
    "opencode.json": ["{ bad"],
    ".codex/config.toml": ['[mcp_servers.wiki-manager]\ncommand = "npx\n', '[mcp_servers.wiki-manager]\ncommand = npx\n', '[mcp_servers.wiki-manager]\ncommand = "a"\ncommand = "b"\n'],
  };
  const root = path.join(ARTIFACTS_ROOT, "verify-invalid-config");
  for (const [file, contents] of Object.entries(cases)) {
    for (const content of contents) {
      prepareScratch(root);
      writeFiles(root, { [file]: content, "AGENTS.md": LEGACY_AGENTS_BLOCK });
      const before = snapshotTree(root);
      expectFailure(process.execPath, [CLI, "install", root], `wiki-kit: ${file}: `);
      assert(snapshotTree(root) === before, `a bad ${file} left a half-done install (${content})`);
    }
  }
}

function verifyUserFilesSurvive() {
  // Same names as old wiki-kit files, but nothing shows that wiki-kit wrote them.
  const mine = {
    ".agents/plugins/marketplace.json": '{"name":"my-company","plugins":[]}',
    ".agents/skills/migrate-wiki/SKILL.md": "mine",
    ".agents/README.md": "# Wiki Kitchen notes\n",
    ".agents/package.json": '{\n  "private": true,\n  "type": "commonjs"\n}\n',
    ".agents/update-wiki-kit.sh": "echo mine\n",
    ".agents/skills/wiki/notes.md": "my note",
    ".dsh/package.json": '{"type":"module","name":"mine"}',
    ".dsh/README.md": "# DeepSeek Harness integration\n\nOur own notes.\n",
    ".dsh/mcp.servers.yml": "servers:\n  wiki-manager:\n    command: mine\n",
  };
  assertExactEdits("user-files", mine, mine, ["install"]);

  // Beside a real old install, a marketplace file the user replaced still survives.
  const root = path.join(ARTIFACTS_ROOT, "verify-user-files-legacy");
  prepareScratch(root);
  writeLegacyInstall(root, ".agents");
  writeFiles(root, { ".agents/plugins/marketplace.json": mine[".agents/plugins/marketplace.json"] });
  wiki(["update", root]);
  assertNoLegacy(root);
  assert(fs.readFileSync(path.join(root, ".agents/plugins/marketplace.json"), "utf8") === mine[".agents/plugins/marketplace.json"], "a user marketplace.json was deleted");
}

const OWN_SKILL = "---\nname: wiki\ndescription: How our team uses wiki-manager and wiki_search.\n---\n";

// Content decides, per file: a name or a mention of the kit is not enough.
function verifyLookalikesSurvive() {
  const mine = {
    ".agents/update-wiki-kit.sh": "#!/bin/sh\nnpx @ihorleleka/wiki-kit update . && ./notify.sh\n",
    ".agents/README.md": "# Wiki Kit\n\nHow our team uses wiki-kit and wiki-manager.\n",
    ".agents/package.json": SHIPPED["package.json"],
  };
  const root = assertExactEdits("lookalikes", mine, mine, ["install"]);
  const kept = wiki(["update", root]).stdout;
  assert(/^Kept, not recognised as wiki-kit files: \.agents\/update-wiki-kit\.sh$/m.test(kept), `install did not say what it kept: ${kept}`);

  // The same beside an old install, in the default and in a custom folder.
  for (const agentsDir of [".agents", "ai"]) {
    const marked = path.join(ARTIFACTS_ROOT, `verify-lookalikes-${agentsDir.replace(/\W/g, "")}`);
    prepareScratch(marked);
    writeLegacyInstall(marked, agentsDir);
    const own = {
      "run-wiki-manager.mcp.js": "// my fork of wiki-manager\n",
      "README.md": mine[".agents/README.md"],
      "skills/wiki-maintenance/SKILL.md": "my team rota",
      "skills/migrate-wiki/data.csv": "x",
      ...(agentsDir === ".agents" ? {} : { "skills/wiki/SKILL.md": OWN_SKILL }),
    };
    writeFiles(path.join(marked, agentsDir), own);
    const report = wiki(["update", marked]).stdout;
    for (const [file, content] of Object.entries(own)) {
      assert(fs.existsSync(path.join(marked, agentsDir, file)), `update deleted the user's ${agentsDir}/${file}`);
      assert(fs.readFileSync(path.join(marked, agentsDir, file), "utf8") === content, `update changed ${agentsDir}/${file}`);
      const named = file.startsWith("skills/wiki/") ? file : file.split("/").slice(0, 2).join("/");
      assert(new RegExp(`^Kept, .*${agentsDir}/${named}`, "m").test(report), `update did not mention ${agentsDir}/${file}: ${report}`);
    }
    for (const gone of ["wiki-manager-contract.js", "update-wiki-kit.sh", "plugins", ".wiki-kit-install.json"]) {
      assert(!fs.existsSync(path.join(marked, agentsDir, gone)), `legacy ${agentsDir}/${gone} remains`);
    }
  }
}

// A folder link that Windows lets every user create.
function link(target, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file, process.platform === "win32" ? "junction" : "dir");
}

function assertRefused(root, expected, options) {
  const before = snapshotTree(root);
  expectFailure(process.execPath, [CLI, "install", root], expected, options);
  assert(snapshotTree(root) === before, `a refused install changed something (${expected})`);
}

function verifyOwnWikiSkill() {
  const root = path.join(ARTIFACTS_ROOT, "verify-own-skill");
  const outside = path.join(ARTIFACTS_ROOT, "verify-own-skill-outside");
  for (const file of [".agents/skills/wiki/SKILL.md", ".claude/skills/wiki/SKILL.md", ".claude/skills/wiki/references/authoring.md"]) {
    prepareScratch(root);
    writeFiles(root, { [file]: OWN_SKILL });
    assertRefused(root, `${file}: this is not the wiki-kit skill`);
    expectFailure(process.execPath, [CLI, "update", root, "--skip-root"], "rename your skill's folder");
  }

  // An older copy, also one checked out with CRLF, and an empty file are replaced.
  prepareScratch(root);
  writeFiles(root, { ".agents/skills/wiki/SKILL.md": SHIPPED_SKILL.replace(/\n/g, "\r\n"), ".claude/skills/wiki/SKILL.md": "" });
  wiki(["update", root]);
  assertSkills(root);

  // So is our own skill after an edit: another description, no frontmatter, rewrapped lines.
  const packaged = (file) => fs.readFileSync(path.join(ROOT, "skills", "wiki", file), "utf8").replace(/\r\n/g, "\n");
  const skill = packaged("SKILL.md");
  const rewrap = (text, width) => text.replace(/\s+/g, " ").replace(new RegExp(`(.{1,${width}})(?: |$)`, "g"), "$1\n  ");
  for (const edited of [
    skill.replace(/^description: .*$/m, "description: Ours."),
    skill.replace(/^---\n[\s\S]*?\n---\n/, ""),
    "---\nname: wiki\ndescription: Ours.\n---\nWiki packets are generated\nretrieval artifacts.\n",
    ...[60, 71, 80, 97].map((width) => rewrap(SHIPPED_SKILL, width)),
  ]) {
    writeFiles(root, { ".agents/skills/wiki/SKILL.md": edited });
    wiki(["update", root]);
    assertSkills(root);
  }
  for (const file of ["references/authoring.md", "references/recovery.md", "agents/openai.yaml"]) {
    writeFiles(root, { [`.agents/skills/wiki/${file}`]: rewrap(packaged(file).split("\n").slice(2).join("\n"), 40) });
    wiki(["update", root]);
    assert(fs.readFileSync(path.join(root, ".agents/skills/wiki", file)).equals(fs.readFileSync(path.join(ROOT, "skills/wiki", file))), `update did not refresh an edited ${file}`);
  }

  // A folder linked to a place outside the repository belongs to someone else.
  for (const linked of [".claude/skills/wiki", ".claude/skills", ".agents"]) {
    prepareScratch(root);
    prepareScratch(outside);
    writeFiles(outside, { "SKILL.md": SHIPPED_SKILL, "wiki/SKILL.md": SHIPPED_SKILL, "skills/wiki/SKILL.md": SHIPPED_SKILL });
    link(outside, path.join(root, linked));
    const before = snapshotTree(outside);
    assertRefused(root, "is outside the repository");
    assert(snapshotTree(outside) === before, `install wrote through ${linked}`);
  }

  // Inside the repository a link is fine, even one to the packaged skill itself.
  const kit = path.join(ARTIFACTS_ROOT, "verify-own-skill-kit");
  prepareScratch(kit);
  for (const part of ["bin", "runtime", "skills", "package.json"]) fs.cpSync(path.join(ROOT, part), path.join(kit, part), { recursive: true });
  link(path.join(kit, "skills", "wiki"), path.join(kit, ".claude", "skills", "wiki"));
  link(path.join(kit, ".agents", "skills"), path.join(kit, "unused"));
  run(process.execPath, [path.join(kit, "bin", "wiki-kit.js"), "install", kit]);
  assertSkills(kit);
}

// Makes one file operation fail, as a full disk or another program's lock would.
const FAULTS = `
const fs = require("fs");
const write = fs.writeFileSync;
for (const fault of process.env.FAULT.split(";;")) {
  const [operation, pattern, code, partial] = fault.split("|");
  const original = fs[operation];
  let hit = false;
  fs[operation] = (...args) => {
    const file = String(args[operation === "renameSync" ? 1 : 0]).replace(/\\\\/g, "/");
    if (hit && partial !== "always" || !new RegExp(pattern).test(file)) return original(...args);
    hit = true;
    if (partial === "edit") {
      write(".claude/settings.json", "{ \\"edited\\": true }");
      return original(...args);
    }
    if (partial === "cut-in-place") write(args[0], "cut", { flag: "r+" });
    if (partial === "cut") write(args[0], String(args[1]).slice(0, 20));
    throw Object.assign(new Error(code + ": simulated"), { code });
  };
}
`;

function verifyFailedWritesLeaveNothing() {
  const root = path.join(ARTIFACTS_ROOT, "verify-half-install");
  const settings = '{\n  "model": "user-model",\n  "env": { "A": "1" }\n}\n';
  const files = {
    ".claude/settings.json": settings,
    "AGENTS.md": `# Mine\n\n${LEGACY_AGENTS_BLOCK}`,
    "CLAUDE.md": LEGACY_CLAUDE_BLOCK,
    ".gitattributes": "*.png binary\n# BEGIN WIKI-KIT MANAGED LINE ENDINGS\nx\n# END WIKI-KIT MANAGED LINE ENDINGS\n",
  };
  const reset = (more = {}) => {
    prepareScratch(root);
    writeFiles(root, { ...files, ...more });
  };

  for (const name of ["AGENTS.md", "CLAUDE.md", ".gitattributes", ".claude/settings.json"]) {
    reset();
    fs.chmodSync(path.join(root, name), 0o444);
    // root may write to read-only files
    if (process.getuid?.() !== 0) assertRefused(root, `wiki-kit: ${name}: `);
    fs.chmodSync(path.join(root, name), 0o644);
  }
  for (const [name, more] of [[".vscode", {}], [".agents", {}], [".claude", { ".claude/settings.json": undefined }]]) {
    prepareScratch(root);
    writeFiles(root, Object.fromEntries(Object.entries({ ...files, ...more, [name]: "a file\n" }).filter(([, content]) => content !== undefined)));
    assertRefused(root, "wiki-kit: ");
  }

  const preload = path.join(ARTIFACTS_ROOT, "faults.js");
  fs.writeFileSync(preload, FAULTS);
  const withFault = (fault) => ({ env: { ...process.env, FAULT: fault, NODE_OPTIONS: `--require "${preload.replace(/\\/g, "/")}"` } });
  // An existing file is renamed over on POSIX and written in place on Windows.
  const windows = process.platform === "win32";
  for (const fault of [
    "writeFileSync|/\\.claude/settings\\.json\\.|ENOSPC|cut",
    "writeFileSync|/\\.gitattributes\\.|ENOSPC|cut",
    windows ? "writeFileSync|/\\.claude/settings\\.json$|EIO|cut" : "renameSync|/\\.claude/settings\\.json$|EPERM|always",
    "renameSync|/\\.vscode/settings\\.json$|EPERM|always",
    "renameSync|/CLAUDE\\.md\\.|EPERM|always",
  ]) {
    reset();
    assertRefused(root, "simulated", withFault(fault));
  }

  // A clean-up that fails too does not hide the cause.
  reset();
  expectFailure(process.execPath, [CLI, "install", root], "EIO: simulated", withFault("renameSync|/\\.vscode/settings\\.json$|EIO|always;;rmSync|\\.tmp$|EACCES|always"));
  for (const [name, content] of Object.entries(files)) {
    assert(fs.readFileSync(path.join(root, name), "utf8") === content, `a failed clean-up left ${name} changed`);
  }

  // An edit saved while the install runs wins.
  reset();
  const { env: editing } = withFault("writeFileSync|/\\.gitattributes\\.||edit");
  expectFailure(process.execPath, [CLI, "install", root], ".claude/settings.json: ", { cwd: root, env: editing });
  assert(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8") === '{ "edited": true }', "install overwrote an edit made meanwhile");
  assert(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8") === files["AGENTS.md"] && !fs.existsSync(path.join(root, ".mcp.json")), "install changed files although one was edited meanwhile");

  // Two names for one file are not mistaken for such an edit.
  if (!windows) {
    reset();
    fs.rmSync(path.join(root, "CLAUDE.md"));
    fs.symlinkSync("AGENTS.md", path.join(root, "CLAUDE.md"));
    wiki(["install", root]);
    assert(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8") === "# Mine\n", "a linked CLAUDE.md was not cleaned");
  }

  // Temporary files of a killed run go; those of a running one and other names stay.
  reset();
  const ended = spawnSync(process.execPath, ["-e", "0"]).pid;
  const abandoned = [`.mcp.json.wiki-kit-${ended}-0.tmp`, `.claude/skills/wiki/SKILL.md.wiki-kit-${ended}-12.tmp`];
  const others = [`.mcp.json.wiki-kit-${process.pid}-0.tmp`, `.mcp.json.wiki-kit-${ended}.tmp`, "notes.tmp"];
  writeFiles(root, Object.fromEntries([...abandoned, ...others].map((file) => [file, "x"])));
  wiki(["install", root]);
  for (const file of abandoned) assert(!fs.existsSync(path.join(root, file)), `install left ${file} of a killed run`);
  for (const file of others) {
    assert(fs.existsSync(path.join(root, file)), `install deleted ${file}`);
    fs.rmSync(path.join(root, file));
  }

  // A private file stays private, also while it changes, and keeps its other names.
  if (windows) {
    reset();
    const target = path.join(root, ".claude", "settings.json");
    const linked = path.join(root, "same-file.json");
    fs.linkSync(target, linked);
    run("icacls", [target, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`]);
    run("attrib", ["+H", target]);
    const state = () => run("icacls", [target]).stdout + run("attrib", [target]).stdout;
    const before = state();
    wiki(["install", root]);
    assertEntries(root);
    assert(state() === before, `install changed the permissions of a private file:\n${before}${state()}`);
    assert(fs.readFileSync(linked).equals(fs.readFileSync(target)), "install broke a hard link");
    fs.writeFileSync(target, settings, { flag: "r+" });
    fs.truncateSync(target, settings.length);
    assertRefused(root, "simulated", withFault("writeFileSync|/\\.claude/settings\\.json$|EIO|cut-in-place"));
    assert(state() === before, "a failed install changed the permissions of a private file");
  }
  // Another program's short lock (a virus scanner, an indexer) is waited for.
  reset();
  wiki(["install", root], withFault(["renameSync|/\\.vscode/settings\\.json$|EPERM|once", "writeFileSync|/\\.claude/settings\\.json$|EBUSY|once"].join(";;")));
  assertEntries(root);
  assert(fs.readdirSync(root, { recursive: true }).every((file) => !file.endsWith(".tmp")), "install left temporary files");

  if (process.platform !== "win32") {
    reset();
    fs.chmodSync(path.join(root, ".claude/settings.json"), 0o600);
    fs.mkdirSync(path.join(root, "dotfiles"));
    fs.writeFileSync(path.join(root, "dotfiles", "mcp.json"), "{}\n");
    fs.symlinkSync("dotfiles/mcp.json", path.join(root, ".mcp.json"));
    wiki(["install", root]);
    assert((fs.statSync(path.join(root, ".claude/settings.json")).mode & 0o777) === 0o600, "install changed a config's file mode");
    assert(fs.lstatSync(path.join(root, ".mcp.json")).isSymbolicLink(), "install replaced a linked config");
    assert(readJson(path.join(root, "dotfiles", "mcp.json")).mcpServers["wiki-manager"], "install did not write through a linked config");
  }
}

function verifyExactBlockRemoval() {
  const crlf = (text) => text.replace(/\n/g, "\r\n");
  const attributes = "# BEGIN WIKI-KIT MANAGED LINE ENDINGS\nwiki/**/*.md text eol=lf\n# END WIKI-KIT MANAGED LINE ENDINGS\n";
  const before = "\n\n    code first\n\nhard break  \n\n\n";
  const after = "\n\n    code after\n\ntail  \n\n\n";
  assertExactEdits("blocks", {
    "AGENTS.md": before + LEGACY_AGENTS_BLOCK + after,
    "CLAUDE.md": crlf(`# Mine\n\n${LEGACY_CLAUDE_BLOCK}\n    code\nmore`),
    ".gitattributes": crlf(`*.png binary\n\n${attributes}\n*.sh eol=lf\n`),
  }, {
    "AGENTS.md": before + after,
    "CLAUDE.md": crlf("# Mine\n\n\n    code\nmore"),
    ".gitattributes": crlf("*.png binary\n\n\n*.sh eol=lf\n"),
  });
  // The blank line old versions put before an appended block goes with it; other bytes are not decoded.
  assertExactEdits("blocks-appended", {
    "AGENTS.md": Buffer.from(`caf\xe9\n\n${LEGACY_AGENTS_BLOCK}`, "latin1"),
    "CLAUDE.md": `${LEGACY_CLAUDE_BLOCK}mid\n${LEGACY_CLAUDE_BLOCK}`,
    ".gitattributes": crlf(`*.png binary\n\n${attributes}`),
  }, {
    "AGENTS.md": Buffer.from("caf\xe9\n", "latin1"),
    "CLAUDE.md": "mid\n",
    ".gitattributes": "*.png binary\r\n",
  });
  const unterminated = `# T\n${MANAGED_BEGIN}\nmy text\n`;
  assertExactEdits("blocks-unterminated", { "AGENTS.md": unterminated + LEGACY_AGENTS_BLOCK, "CLAUDE.md": unterminated }, { "AGENTS.md": unterminated, "CLAUDE.md": unterminated });
}

function verifyDoctorAndNotes() {
  const root = path.join(ARTIFACTS_ROOT, "verify-doctor-entries");
  prepareScratch(root);
  const installed = wiki(["install", root]).stdout;
  assert(installed.includes("[mcp_servers.wiki-manager]") && installed.includes("trusted") && installed.includes("opencode.json"), "install did not say how to add Codex and OpenCode");
  wiki(["doctor", root]);
  writeFiles(root, { ".codex/config.toml": '[mcp_servers.other]\ncommand = "x"\n', "opencode.json": "{}\n" });
  const doctor = wiki(["doctor", root]).stdout;
  assert(/\[info\] \.codex\/config\.toml has no wiki-manager entry/.test(doctor) && doctor.includes("startup_timeout_sec"), `doctor did not explain a missing Codex entry: ${doctor}`);
  assert(/\[info\] opencode\.json has no wiki-manager entry/.test(doctor), "doctor did not explain a missing OpenCode entry");

  writeFiles(root, {
    ".codex/config.toml": '[mcp_servers.wiki-manager]\ncommand = "node"\nargs = ["old"]\n',
    "opencode.json": '{ "mcp": { "wiki-manager": { "type": "local", "command": ["node", "old"] } } }\n',
  });
  expectFailure(process.execPath, [CLI, "doctor", root], "[fail] managed wiki-manager entries are current");
  const updated = wiki(["update", root]).stdout;
  assert(!updated.includes("trusted") && !updated.includes("[mcp_servers"), "update repeated the setup note for configured clients");
  wiki(["doctor", root]);

  // One client is enough: the others are only pointed out. Without any, doctor fails.
  const clients = [".vscode/mcp.json", ".codex/config.toml", "opencode.json"];
  const entries = Object.fromEntries(clients.map((file) => [file, fs.readFileSync(path.join(root, file))]));
  const breakages = [() => fs.rmSync(path.join(root, ".mcp.json"), { force: true }), () => fs.writeFileSync(path.join(root, ".mcp.json"), '{ "mcpServers": {} }\n')];
  for (const removeEntry of breakages) {
    removeEntry();
    for (const only of clients) {
      for (const file of clients) fs.rmSync(path.join(root, file), { force: true });
      writeFiles(root, { [only]: entries[only] });
      const report = wiki(["doctor", root]).stdout;
      assert(/\[info\] \.mcp\.json has no wiki-manager entry; Claude Code, Copilot CLI and DSH will not see the wiki tools.*wiki-kit update \./.test(report), `doctor did not explain the missing .mcp.json entry beside ${only}: ${report}`);
    }
    fs.rmSync(path.join(root, "opencode.json"));
    expectFailure(process.execPath, [CLI, "doctor", root], "[fail] managed wiki-manager entries are current - .mcp.json: wiki-manager entry is missing");
  }
  // A VS Code file without the entry is no failure either while another client has it.
  writeFiles(root, { ".vscode/mcp.json": '{ "servers": {} }\n', ".codex/config.toml": entries[".codex/config.toml"] });
  assert(wiki(["doctor", root]).stdout.includes("[info] .vscode/mcp.json has no wiki-manager entry"), "doctor did not explain a missing VS Code entry");
  writeFiles(root, { ".codex/config.toml": '[mcp_servers.wiki-manager]\ncommand = "node"\nargs = ["old"]\n' });
  expectFailure(process.execPath, [CLI, "doctor", root], ".codex/config.toml: wiki-manager must launch");
}

// A stand-in for the Docker CLI, so service lifecycles can be tested without
// Docker. PATH holds a placeholder for wiki-kit and the runner to find, and a
// preload runs this script instead of it (and records which file was chosen);
// `docker run` starts a small HTTP service that behaves like kb-service.
const FAKE_DOCKER = {
  "preload.js": `
const cp = require("child_process");
const fs = require("fs");
const path = require("path");
for (const name of ["spawn", "spawnSync"]) {
  const original = cp[name];
  cp[name] = (command, args, options) => {
    if (!/^docker(\\.exe)?$/i.test(path.basename(command))) return original(command, args, options);
    fs.appendFileSync(path.join(process.env.FAKE_DOCKER_STATE, "commands.log"), command + "\\n");
    return original(process.execPath, [path.join(__dirname, "docker.js"), ...args], options);
  };
}
// Ctrl-C cannot be sent portably; raise the same event once the container exists.
if (process.env.FAKE_INTERRUPT && /wiki-kit\\.js$/.test(process.argv[1] || "")) {
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(process.env.FAKE_DOCKER_STATE, process.env.FAKE_INTERRUPT))) return;
    clearInterval(timer);
    process.emit("SIGINT", "SIGINT");
  }, 20);
  timer.unref();
}
`,
  "docker.js": `
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const state = process.env.FAKE_DOCKER_STATE;
let args = process.argv.slice(2);
if (args[0] === "container") args = args.slice(1);
const option = (name) => { const at = args.indexOf(name); return at === -1 ? "" : args[at + 1]; };
const values = (name) => args.filter((_, at) => args[at - 1] === name);
const file = (name) => path.join(state, name);
const load = (name) => { try { return JSON.parse(fs.readFileSync(file(name), "utf8")); } catch { return null; } };
const fail = (message) => { console.error(message); process.exit(1); };
fs.appendFileSync(path.join(state, "calls.log"), args.join(" ") + "\\n");
if (args[0] === "info") console.log("fake");
else if (args[0] === "image") console.log("[{}]");
else if (args[0] === "run") {
  const name = option("--name");
  const volume = args.find((arg) => arg.endsWith(":/workspace/.kb"));
  if (fs.existsSync(file(name))) fail("Conflict. The container name is already in use");
  for (const other of fs.readdirSync(state)) if (load(other)?.volume === volume) fs.appendFileSync(path.join(state, "overlap.log"), name + " " + other + "\\n");
  // The daemon finishes a request even when the client that sent it is killed.
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  if (process.env.FAKE_INTERRUPT === "starting.log") {
    spawn(process.execPath, [__filename, ...args], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, FAKE_INTERRUPT: "", FAKE_DELAY: "1000" } }).unref();
    fs.writeFileSync(path.join(state, "starting.log"), "");
    pause(10000);
  }
  pause(Number(process.env.FAKE_DELAY) || 0);
  const [hostIp, port] = option("-p").split(":");
  const service = spawn(process.execPath, [path.join(__dirname, "service.js"), port, hostIp], { detached: true, stdio: "ignore", windowsHide: true });
  service.unref();
  fs.writeFileSync(file(name), JSON.stringify({ pid: service.pid, hostIp, port, volume, policy: option("--restart") || "no", image: args[args.length - 1], env: values("-e"), mounts: values("-v").map((spec) => spec.match(/^(.+?):(\\/[^:]*)/).slice(1)) }));
  console.log(name);
} else if (args[0] === "inspect") {
  const container = load(args[1]);
  if (!container) fail("Error: No such object: " + args[1]);
  const ports = { "1111/tcp": [{ HostIp: container.hostIp, HostPort: container.port }] };
  const format = option("--format");
  if (format.includes("Ports")) console.log(JSON.stringify(ports["1111/tcp"][0]));
  else if (format.includes("RestartPolicy")) console.log(format.replace("{{.HostConfig.RestartPolicy.Name}}", container.policy.split(":")[0]).replace("{{.HostConfig.RestartPolicy.MaximumRetryCount}}", container.policy.split(":")[1] || "0"));
  else console.log(JSON.stringify([{ Id: args[1], State: { Running: true, Status: "running" }, Config: { Image: container.image, Labels: {}, Env: container.env }, NetworkSettings: { Ports: ports }, Mounts: container.mounts.map(([Source, Destination]) => ({ Source, Destination })) }]));
} else if (args[0] === "update") {
  fs.writeFileSync(file(args[3]), JSON.stringify({ ...load(args[3]), policy: args[2] }));
} else if (args[0] === "rm") {
  const name = args[args.length - 1];
  const container = load(name);
  // Like the real CLI, \`rm -f\` succeeds for a container that does not exist.
  if (!container) console.error("Error response from daemon: No such container: " + name);
  else {
    try { process.kill(container.pid); } catch {}
    fs.rmSync(file(name));
    console.log(name);
  }
}
`,
  "service.js": `
const http = require("http");
const started = Date.now();
const mode = process.env.FAKE_INDEX || "slow";
const stamp = "2026-01-01T00:00:00+00:00";
let audits = 0;
const index = () => {
  const done = mode === "slow" && Date.now() - started > (Number(process.env.FAKE_INDEX_MS) || 2500);
  const failed = mode === "broken" || (mode === "fail" && Date.now() - started > 1500);
  return done
    ? { indexing_state: "idle", last_success_utc: stamp, last_error: "", progress_processed: 2, progress_total: 2 }
    : { indexing_state: failed ? "error" : "indexing", last_success_utc: "", last_error: failed ? "model exploded" : "", progress_processed: 1, progress_total: 2 };
};
http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const state = index();
    const send = (code, value) => { response.writeHead(code, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)); };
    if (request.url === "/health") {
      const status = state.last_success_utc ? "ok" : state.last_error ? "degraded" : "starting";
      return send(status === "degraded" ? 503 : 200, { status, service: state.last_success_utc ? "ready" : state.indexing_state, mcp: "running", ...state });
    }
    if (request.method !== "POST") return send(405, {});
    const message = JSON.parse(body);
    if (message.id === undefined) return send(202, {});
    if (message.method === "initialize") return send(200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake" } } });
    const ready = Boolean(state.last_success_utc);
    const payload = message.params.name === "wiki_search"
      ? { results: ready ? [{ source: "a.md", relevance_score: 1 }] : [], diagnostics: ready ? {} : { message: "treat this as a knowledge gap" } }
      : { total_files: 1, files: [], verification: { queue: ready ? ["a.md"] : [] }, audit: { status: "idle", stale: (audits += 1) === 1, last_success_utc: stamp }, index: state };
    send(200, { jsonrpc: "2.0", id: message.id, result: { structuredContent: payload, content: [] } });
  });
}).listen(Number(process.argv[2]), process.argv[3]);
setTimeout(() => process.exit(0), 60000);
`,
};

function placeDocker(dir) {
  writeFiles(dir, { [process.platform === "win32" ? "docker.exe" : "docker"]: "#!/bin/sh\nexit 97\n" });
  if (process.platform !== "win32") fs.chmodSync(path.join(dir, "docker"), 0o755);
}

function fakeDocker(name, extraEnv = {}) {
  const dir = path.join(ARTIFACTS_ROOT, "fake-docker-service");
  const root = path.join(ARTIFACTS_ROOT, `verify-service-${name}`);
  const state = path.join(ARTIFACTS_ROOT, `verify-service-${name}-state`);
  prepareScratch(root);
  prepareScratch(state);
  writeFiles(dir, FAKE_DOCKER);
  const bin = path.join(dir, "bin");
  placeDocker(bin);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([variable]) => !/^path$/i.test(variable))),
    PATH: bin,
    NODE_OPTIONS: `--require "${path.join(dir, "preload.js").replace(/\\/g, "/")}"`,
    FAKE_DOCKER_STATE: state,
    KB_CONTAINER_NAME: `fake-${name}`,
    KB_VOLUME: `fake-${name}-data`,
    ...extraEnv,
  };
  const containers = () => fs.readdirSync(state).filter((file) => !file.endsWith(".log"));
  return {
    root,
    bin,
    env,
    containers,
    commands: () => new Set(fs.readFileSync(path.join(state, "commands.log"), "utf8").trim().split("\n")),
    calls: () => fs.readFileSync(path.join(state, "calls.log"), "utf8").trim().split("\n"),
    mounts: () => JSON.parse(fs.readFileSync(path.join(state, `fake-${name}`), "utf8")).mounts.map(([, target]) => target),
    policy: () => JSON.parse(fs.readFileSync(path.join(state, `fake-${name}`), "utf8")).policy,
    overlapped: () => fs.existsSync(path.join(state, "overlap.log")),
    cli: (args, more = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", windowsHide: true, env: { ...env, ...more }, timeout: 90000 }),
    start: (args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, windowsHide: true, env, timeout: COMMAND_TIMEOUT_MS });
      children.add(child);
      const result = { status: null, stdout: "", stderr: "" };
      child.stdout.on("data", (chunk) => { result.stdout += chunk; });
      child.stderr.on("data", (chunk) => { result.stderr += chunk; });
      child.on("close", (status) => {
        children.delete(child);
        resolve({ ...result, status });
      });
    }),
    // Resolves when `running` has its container; fails if it ends without one.
    containerStarted: async (running) => {
      let ended = null;
      running.then((result) => { ended = result; });
      while (containers().length === 0) {
        assert(!ended, `no container was started: ${ended?.stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    dispose: () => { for (const container of containers()) run(process.execPath, [path.join(dir, "docker.js"), "rm", "-f", container], { env }); },
  };
}

async function verifyIndexWait() {
  // Long enough that a busy machine still finds the index unfinished.
  const fake = fakeDocker("wait", { FAKE_INDEX_MS: "8000" });
  try {
    // Both at once on a cold index: each waits for the first pass, neither disturbs the other.
    const [search, report] = await Promise.all([fake.start(["search", fake.root, "q", "--json"]), fake.start(["schema-report", fake.root, "--json"])]);
    assert(search.status === 0 && JSON.parse(search.stdout).results.length === 1, `search answered before the index was ready: ${search.stdout}${search.stderr}`);
    assert(/wiki index/.test(search.stderr), "search did not report on stderr that it waits for the index");
    assert(report.status === 0 && JSON.parse(report.stdout).verification.queue.length === 1, `schema-report answered before the index was ready: ${report.stdout}${report.stderr}`);
    assert(fake.containers().length === 0, `a temporary container was left behind: ${fake.containers()}`);

    assert(fake.cli(["start", fake.root]).status === 0, "start failed");
    const attached = fake.cli(["search", fake.root, "q"]);
    assert(attached.status === 0 && attached.stdout.includes("1 result(s)"), `search right after start answered too early: ${attached.stdout}${attached.stderr}`);
    assert(fake.containers().join() === "fake-wait", "search removed the managed container");
  } finally {
    fake.dispose();
  }

  await Promise.all([["fail", "model exploded", {}], ["broken", "model exploded", { KB_HEALTH_TIMEOUT_MS: "3000" }], ["never", "not ready", { WIKI_KIT_INDEX_TIMEOUT_MS: "1500" }]].map(async ([mode, expected, more]) => {
    const broken = fakeDocker(`index-${mode}`, { FAKE_INDEX: mode, KB_HEALTH_TIMEOUT_MS: "8000", ...more });
    try {
      for (const args of [["search", broken.root, "q"], ["schema-report", broken.root]]) {
        const result = await broken.start(args);
        assert(result.status === 1 && result.stdout === "" && result.stderr.includes(expected), `${args[0]} did not explain an unusable index (${mode}): ${result.status} ${result.stdout}${result.stderr}`);
        assert(broken.containers().length === 0, "a failed run left its temporary container");
      }
    } finally {
      broken.dispose();
    }
  }));
}

async function verifyTemporaryContainer() {
  // A session or `start` that begins meanwhile keeps its container and its own index volume.
  const fake = fakeDocker("race");
  try {
    const search = fake.start(["search", fake.root, "q"]);
    await fake.containerStarted(search);
    assert(fake.cli(["start", fake.root]).status === 0, "start failed beside a temporary container");
    assert((await search).status === 0, "search failed when a managed container started");
    assert(fake.containers().join() === "fake-race", `the managed container did not survive: ${fake.containers()}`);
    assert(!fake.overlapped(), "two containers indexed into the same volume");
  } finally {
    fake.dispose();
  }

  // `stop` clears what a killed run left behind, but not a container that is in use.
  const killed = fakeDocker("killed");
  try {
    const leftover = { ...killed.env, KB_CONTAINER_NAME: "fake-killed-cli", KB_VOLUME: "fake-killed-data-cli" };
    run(process.execPath, [CLI, "start", killed.root], { env: leftover });
    assert(killed.containers().join() === "fake-killed-cli", "the leftover fixture did not start");
    assert(killed.cli(["stop", killed.root]).status === 0 && killed.containers().length === 0, "stop left a killed run's container");
    const search = killed.start(["search", killed.root, "q"]);
    await killed.containerStarted(search);
    killed.cli(["stop", killed.root]);
    assert((await search).status === 0, "stop removed the container of a running search");
  } finally {
    killed.dispose();
  }

  // A killed run's lock is void even when its process id belongs to someone else now.
  const stale = fakeDocker("stale");
  try {
    const lock = path.join(TEMP_ROOT, "wiki-kit-fake-stale-cli.lock");
    const abandon = () => {
      fs.writeFileSync(lock, String(process.pid));
      const old = new Date(Date.now() - 5 * 60000);
      fs.utimesSync(lock, old, old);
    };
    abandon();
    const search = stale.start(["search", stale.root, "q"]);
    const waited = setTimeout(() => { for (const child of children) child.kill(); }, 30000);
    const started = Date.now();
    let refreshed = 0;
    let ended = false;
    search.then(() => { ended = true; });
    while (!ended) {
      // Backdating the lock shows whether its owner keeps it fresh.
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        if (fs.readFileSync(lock, "utf8") === String(process.pid)) continue;
        if (refreshed === 0) {
          fs.utimesSync(lock, new Date(started - 60000), new Date(started - 60000));
          refreshed = 1;
        } else if (fs.statSync(lock).mtimeMs >= started) refreshed = 2;
      } catch {}
    }
    clearTimeout(waited);
    assert((await search).status === 0, "a lock left by a killed run blocked search");
    assert(refreshed === 2, "a running search did not keep its lock fresh");
    assert(!fs.existsSync(lock), "search left its lock behind");
  } finally {
    stale.dispose();
  }

  const interrupted = fakeDocker("int");
  try {
    // Once while the service runs, once while `docker run` is still creating it.
    for (const moment of ["fake-int-cli", "starting.log"]) {
      const result = interrupted.cli(["search", interrupted.root, "q"], { FAKE_INTERRUPT: moment });
      assert(result.status === 130, `an interrupted search exited with ${result.status}: ${result.stdout}${result.stderr}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      assert(interrupted.containers().length === 0, `Ctrl-C left the temporary container running (${moment})`);
    }
    assert(interrupted.cli(["search", interrupted.root, "q"]).status === 0, "search failed after an interrupted run");
  } finally {
    interrupted.dispose();
  }
}

function verifyRestartPolicyKept() {
  const fake = fakeDocker("policy", { FAKE_INDEX: "slow" });
  try {
    fake.cli(["start", fake.root, "--keep-warm"]);
    assert(fake.policy() === "unless-stopped", "--keep-warm did not set the restart policy");
    assert(fake.cli(["restart", fake.root]).status === 0 && fake.policy() === "unless-stopped", "restart dropped the keep-warm policy");
    const update = fake.cli(["update", fake.root], { WIKI_KIT_SKIP_DOCKER: "", KB_IMAGE: "fake/newer:1" });
    assert(update.stdout.includes("Stopping fake-policy") && fake.policy() === "unless-stopped", `update dropped the keep-warm policy: ${update.stdout}${update.stderr}`);
    fake.cli(["stop", fake.root]);
    fake.cli(["start", fake.root]);
    assert(fake.policy() === "no", "a new container must not restart by itself");

    // The checkout becomes a worktree: the runner replaces the container to mount its git data.
    fake.cli(["start", fake.root, "--keep-warm"]);
    const common = path.join(fake.root, "..", "verify-service-policy-git");
    prepareScratch(common);
    writeFiles(common, { "HEAD": "ref: refs/heads/x\n", "objects/.keep": "", "config": `[core]\n\tworktree = ${fake.root.replace(/\\/g, "/")}\n` });
    fs.writeFileSync(path.join(fake.root, ".git"), `gitdir: ${common}\n`);
    assert(fake.cli(["search", fake.root, "q"]).status === 0 && fake.mounts().includes("/repository-git"), "search did not replace a container without the worktree's git data");
    assert(fake.policy() === "unless-stopped", "search dropped the keep-warm policy when the container was replaced");
  } finally {
    fake.dispose();
  }
}

// The marker file comes with the repository, so it may not name just any image.
function verifyOldImageRemoval() {
  const fake = fakeDocker("rmi", { WIKI_KIT_SKIP_DOCKER: "" });
  const repository = DEFAULT_IMAGE.slice(0, DEFAULT_IMAGE.lastIndexOf(":"));
  try {
    for (const defaultImage of [
      "postgres:16", "--force", `-f ${repository}:0.0.1`, repository, `${repository}-other:1`, `other/${repository}:1`,
      `${repository}:1 postgres:16`, `${repository}:1\npostgres:16`, [`${repository}:1`], DEFAULT_IMAGE,
    ]) {
      writeFiles(fake.root, { ".agents/.wiki-kit-install.json": JSON.stringify({ packageName: PACKAGE_METADATA.name, defaultImage }) });
      assert(fake.cli(["update", fake.root]).status === 0, "update failed beside a strange marker");
      const removed = fake.calls().filter((call) => call.startsWith("rmi"));
      assert(removed.length === 0, `update removed the image a marker named (${JSON.stringify(defaultImage)}): ${removed}`);
    }
    writeFiles(fake.root, { ".agents/.wiki-kit-install.json": SHIPPED[".wiki-kit-install.json"] });
    const update = fake.cli(["update", fake.root]);
    assert(fake.calls().includes(`rmi -- ${repository}:0.0.1`) && update.stdout.includes(`Removed old image ${repository}:0.0.1`), "update did not remove its own old image");
  } finally {
    fake.dispose();
  }
}

// A session with another bind address must not take the container from the others.
function verifyChangedBindAddress() {
  const fake = fakeDocker("bind", { KB_ALLOW_NETWORK_EXPOSURE: "1", WIKI_KIT_SKIP_DOCKER: "" });
  const other = { KB_BIND_ADDRESS: "127.0.0.2" };
  const explained = (output) => /published on 127\.0\.0\.1, but this session is configured for 127\.0\.0\.2.*restart \.` with that setting\./.test(output);
  try {
    assert(fake.cli(["start", fake.root]).status === 0, "start failed");
    for (const args of [["start"], ["start", "--keep-warm"], ["search", "q"]]) {
      const result = fake.cli([args[0], fake.root, ...args.slice(1)], other);
      assert(result.status === 1 && explained(result.stderr), `${args.join(" ")} did not explain the changed address: ${result.stderr}`);
    }
    const update = fake.cli(["update", fake.root], other);
    assert(update.status === 0 && explained(update.stderr), `update did not explain the changed address: ${update.stderr}`);
    assert(!/Docker is available/.test(update.stderr), `update blamed Docker for the changed address: ${update.stderr}`);
    assert(fake.policy() === "no" && !fake.calls().some((call) => call.startsWith("rm ")), "a refused start touched the running container");
    // Other systems answer on all of 127.0.0.0/8.
    if (process.platform !== "darwin") {
      assert(fake.cli(["restart", fake.root], other).status === 0, "restart did not apply the changed address");
      assert(fake.cli(["start", fake.root], other).status === 0, "start failed after restart applied the address");
    }
  } finally {
    fake.dispose();
  }
}

// A repository controls its own files and, through npx, node_modules/.bin on PATH.
function verifyDockerFromPath() {
  const fake = fakeDocker("planted", { KB_IMAGE: "fake/image:1" });
  try {
    const planted = path.join(fake.root, "node_modules", ".bin");
    placeDocker(fake.root);
    placeDocker(planted);
    const env = { WIKI_KIT_SKIP_DOCKER: "", PATH: ["", ".", fake.root, planted, fake.env.PATH].join(path.delimiter) };
    for (const args of [["install"], ["status"], ["doctor", "--live"], ["restart", "--keep-warm"], ["update"], ["pull"], ["stop"], ["search", "q"], ["schema-report"]]) {
      const [command, ...rest] = args;
      spawnSync(process.execPath, [CLI, command, ".", ...rest], { cwd: fake.root, env: { ...fake.env, ...env }, encoding: "utf8", windowsHide: true, timeout: 90000 });
      const chosen = [...fake.commands()];
      assert(chosen.length === 1 && path.dirname(chosen[0]) === fake.bin, `${command} did not take docker from PATH: ${chosen}`);
    }

    // Without any docker on PATH the planted one is still not used.
    const bare = { ...env, PATH: [fake.root, planted].join(path.delimiter) };
    const update = fake.cli(["update", fake.root], bare);
    assert(update.status === 0 && update.stderr.includes("Docker is not reachable"), `a missing docker CLI failed the update: ${update.stderr}`);
    assert(fake.cli(["status", fake.root], bare).stdout.includes("(not running)"), "status failed without a docker CLI");
    assert(fake.cli(["doctor", fake.root], bare).stdout.includes("[fail] Docker CLI is available"), "doctor did not report the missing docker CLI");
    assert(fake.commands().size === 1, `a planted docker was used: ${[...fake.commands()]}`);
  } finally {
    fake.dispose();
  }
}

async function main() {
  // Installer/package behavior only; DSH runtime and live Docker checks have
  // dedicated verify-dsh-mcp.js and verify-runner.js entrypoints.
  const scenarios = [
    ["release contracts and repository isolation", verifyContracts],
    ["fresh install, idempotent update and doctor", verifyFreshInstall],
    ["user configuration preservation and idempotent updates", verifyMergedInstall],
    ["skip-root installs only the skill", verifySkipRoot],
    ["status and doctor diagnostics, malformed configs untouched", verifyDiagnostics],
    ["Claude Code startup timeout merges without overwriting user settings", verifyClaudeSettingsMerge],
    ["wiki-kit mcp answers the host handshake while Docker is unreachable", verifyMcpCommand],
    ["CLI validation commands", verifyCliCommands],
    ["migration from older installs and retired AGENTS.md text", verifyLegacyMigration],
    ["docker provisioning is optional and non-fatal", verifyDockerProvisioning],
    ["published package assets and APM layout", verifyPublishedPackage],
    ["JSON configs change only the launcher, byte for byte", verifyExactJsonEdits],
    ["Codex TOML changes only the launcher, byte for byte", verifyExactTomlEdits],
    ["an unusable config stops the install before any write", verifyInvalidConfigsStopEarly],
    ["user files named like old wiki-kit files survive", verifyUserFilesSurvive],
    ["user files that mention wiki-kit survive", verifyLookalikesSurvive],
    ["a user's own wiki skill is never overwritten", verifyOwnWikiSkill],
    ["a failed write leaves the repository as it was", verifyFailedWritesLeaveNothing],
    ["retired blocks are cut byte for byte", verifyExactBlockRemoval],
    ["doctor and install explain missing client entries", verifyDoctorAndNotes],
    ["search and schema-report wait for the index", verifyIndexWait],
    ["temporary containers never disturb the managed one", verifyTemporaryContainer],
    ["restart and update keep the restart policy", verifyRestartPolicyKept],
    ["only our own old images are removed", verifyOldImageRemoval],
    ["a changed bind address is explained and applied by restart", verifyChangedBindAddress],
    ["docker comes from PATH, never from the repository", verifyDockerFromPath],
  ];
  for (const [name, verify] of scenarios) {
    await verify();
    console.log(`verify: ${name}: ok`);
  }
  console.log("verify: ok");
}

main().then(() => process.exit(0), (error) => {
  console.error(`verify: ${error.stack}`);
  process.exit(1);
});
