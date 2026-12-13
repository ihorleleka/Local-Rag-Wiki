#!/usr/bin/env node

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const YAML = require("yaml");

// install/update provision Docker by default; these installer tests must stay
// hermetic. Individual scenarios opt back in by overriding this variable.
process.env.WIKI_KIT_SKIP_DOCKER = "1";

const ROOT = path.resolve(__dirname, "..");
const ARTIFACTS_ROOT = path.join(ROOT, ".artifacts");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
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

function fail(message) {
  console.error(`verify: ${message}`);
  process.exit(1);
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
  const npmCache = path.join(ARTIFACTS_ROOT, ".npm-cache");
  fs.mkdirSync(npmCache, { recursive: true });
  const options = {
    env: {
      ...process.env,
      npm_config_cache: npmCache,
    },
  };

  if (process.env.npm_execpath) {
    return run(process.execPath, [process.env.npm_execpath, ...args], options);
  }
  return run(NPM, args, options);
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

function verifyManifestMatchesService() {
  const manifest = require(path.join(ROOT, "runtime", "wiki-manager-manifest.js"));
  const app = fs.readFileSync(path.join(ROOT, "kb-service", "src", "kb_service", "app.py"), "utf8");
  const serviceTools = new Map();
  const pattern = /@mcp\.tool\(\)\s+(?:async\s+)?def (\w+)\(([\s\S]*?)\)(?:\s*->[^:]+)?:\n/g;
  for (const match of app.matchAll(pattern)) {
    const params = [];
    let depth = 0;
    let current = "";
    for (const char of match[2]) {
      if ("[({".includes(char)) depth += 1;
      if ("])}".includes(char)) depth -= 1;
      if (char === "," && depth === 0) { params.push(current); current = ""; } else current += char;
    }
    params.push(current);
    const parsed = params.map(text => text.trim()).filter(Boolean).map(text => ({
      name: text.split(":")[0].trim(),
      required: !text.includes("="),
    }));
    serviceTools.set(match[1], parsed);
  }
  assert(serviceTools.size >= 10, "could not read the service tool list from app.py");
  assert(
    JSON.stringify([...serviceTools.keys()].sort()) === JSON.stringify(manifest.TOOLS.map(tool => tool.name).sort()),
    "static manifest tool names differ from kb-service/app.py"
  );
  assert(
    JSON.stringify([...serviceTools.keys()].sort()) === JSON.stringify([...COMPATIBILITY.requiredTools].sort()),
    "contract requiredTools differ from kb-service/app.py"
  );
  for (const tool of manifest.TOOLS) {
    const expected = serviceTools.get(tool.name);
    assert(
      JSON.stringify(Object.keys(tool.inputSchema.properties)) === JSON.stringify(expected.map(param => param.name)),
      `static manifest parameters differ from the service for ${tool.name}`
    );
    assert(
      JSON.stringify(tool.inputSchema.required) === JSON.stringify(expected.filter(param => param.required).map(param => param.name)),
      `static manifest required parameters differ from the service for ${tool.name}`
    );
  }
}

function verifyDockerProvisioning() {
  const root = path.join(ARTIFACTS_ROOT, "verify-smoke-docker-provisioning");
  prepareScratch(root);
  const cli = path.join(ROOT, "bin", "wiki-kit.js");

  const skipped = run(process.execPath, [cli, "install", root, "--skip-docker"]);
  assert(skipped.stdout.includes("Skipped Docker setup"), "--skip-docker did not skip Docker provisioning");

  // An unreachable Docker daemon must never fail an install: files are already usable.
  const unreachableHost = process.platform === "win32"
    ? "npipe:////./pipe/wiki-kit-docker-unavailable"
    : "unix:///tmp/wiki-kit-docker-unavailable.sock";
  const unreachable = run(process.execPath, [cli, "update", root], {
    env: { ...process.env, WIKI_KIT_SKIP_DOCKER: "", DOCKER_HOST: unreachableHost },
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
  const meta = YAML.parse(skill.match(/^---\r?\n([\s\S]*?)\r?\n---/)[1]);
  assert(meta.name === "wiki" && meta.description?.trim(), "wiki skill routing metadata is invalid");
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
  expectFailure(process.execPath, [CLI, "install", root, "--nope"], "Unknown option: --nope");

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
  assert(status.includes("MCP configs with unrelated user servers"), "status did not mention preserved user servers");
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
  assert(wiki(["status", root]).stdout.includes(".mcp.json: wiki-manager entry is missing"), "status did not diagnose a missing entry");

  fs.writeFileSync(mcpPath, "{ invalid root MCP\r\n", "utf8");
  const invalid = fs.readFileSync(mcpPath);
  assert(wiki(["status", root]).stdout.includes(".mcp.json: unreadable or invalid"), "status did not report an invalid .mcp.json");
  expectFailure(process.execPath, [CLI, "update", root], "wiki-kit:");
  assert(fs.readFileSync(mcpPath).equals(invalid), "update overwrote a malformed .mcp.json");

  fs.rmSync(path.join(root, ".agents", "skills", "wiki", "SKILL.md"));
  assert(wiki(["status", root]).stdout.includes("Wiki skill (.agents/skills/wiki): missing"), "status did not report a missing skill");
}

const LEGACY_AGENTS_BLOCK = `${MANAGED_BEGIN}\n## Project Knowledge\n\n\`wiki/\` holds the project's contracts.\n${MANAGED_END}\n`;
const LEGACY_CLAUDE_BLOCK = `${MANAGED_BEGIN}\n@AGENTS.md\n${MANAGED_END}\n`;

function writeLegacyInstall(root, agentsDir) {
  const dir = path.join(root, agentsDir);
  fs.mkdirSync(path.join(dir, "integrations"), { recursive: true });
  fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills", "wiki"), { recursive: true });
  fs.mkdirSync(path.join(root, ".dsh"), { recursive: true });
  fs.writeFileSync(path.join(dir, "run-wiki-manager.mcp.js"), "// old runner\n");
  fs.writeFileSync(path.join(dir, "wiki-manager-contract.js"), "// old\n");
  fs.writeFileSync(path.join(dir, "wiki-manager-manifest.js"), "// old\n");
  fs.writeFileSync(path.join(dir, "update-wiki-kit.cmd"), "@echo off\n");
  fs.writeFileSync(path.join(dir, "update-wiki-kit.sh"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(dir, "package.json"), '{\n  "private": true,\n  "type": "commonjs"\n}\n');
  fs.writeFileSync(path.join(dir, "README.md"), "# Wiki Kit\n\nManaged files.\n");
  fs.writeFileSync(path.join(dir, ".wiki-kit-install.json"), JSON.stringify({ packageName: "x", defaultImage: "ihorleleka/project-rag-wiki:0.0.1" }));
  fs.writeFileSync(path.join(dir, "integrations", "local-rag-wiki.integration.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "plugins", "marketplace.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "skills", "wiki", "SKILL.md"), "# old skill\n");
  fs.mkdirSync(path.join(dir, "skills", "initialize-wiki"), { recursive: true });
  fs.writeFileSync(path.join(dir, "skills", "initialize-wiki", "SKILL.md"), "# very old\n");
  fs.writeFileSync(path.join(dir, "mine.txt"), "user file\n");
  fs.writeFileSync(path.join(root, ".dsh", ".dsh-mcp-client.js"), "// Workspace-delivered fork of @deepseek-ai/dsh-mcp-client 0.1.1-rc.2.\n");
  fs.writeFileSync(path.join(root, ".dsh", "README.md"), "# DeepSeek Harness integration\n");
  fs.writeFileSync(path.join(root, ".dsh", "package.json"), '{\n  "type": "module"\n}\n');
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
    const output = wiki(["update", root, "--agents-dir", agentsDir, "--force"]).stdout;
    assert(output.includes("Removed files delivered by older versions"), "update did not report removed legacy files");
    assertNoLegacy(root);
    for (const gone of ["README.md", "integrations", "plugins", ".wiki-kit-install.json", "update-wiki-kit.cmd"]) {
      assert(!fs.existsSync(path.join(root, agentsDir, gone)), `legacy ${agentsDir}/${gone} remains`);
    }
    assert(fs.readFileSync(path.join(root, agentsDir, "mine.txt"), "utf8") === "user file\n", "a user file beside the legacy payload was removed");
    assert(!fs.existsSync(path.join(root, agentsDir, "skills", "initialize-wiki")), "a very old skill directory was not removed");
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
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wiki_list", arguments: {} } },
  ];
  const started = Date.now();
  const result = spawnSync(process.execPath, [CLI, "mcp"], {
    cwd: root,
    env: {
      ...process.env,
      DOCKER_HOST: process.platform === "win32" ? "npipe:////./pipe/wiki-kit-docker-unavailable" : "unix:///tmp/wiki-kit-docker-unavailable.sock",
      KB_DOCKER_DAEMON_TIMEOUT_MS: "100",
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
  assert(/could not start/.test(text) && /Docker Desktop's Linux engine is unavailable/.test(text), "tool error did not explain the Docker failure");
  assert(/npx -y @ihorleleka\/wiki-kit start \./.test(text), "tool error did not give the recovery command");
  assert(Date.now() - started < 30000, "runner did not answer promptly");
  assert(!fs.existsSync(path.join(root, "wiki")), "a Docker-less start must not create wiki/");
}

function verifyCliCommands() {
  expectFailure(process.execPath, [CLI, "search", "."], "search takes a target and a query");
  expectFailure(process.execPath, [CLI, "search", ".", "q", "--top-k", "0"], "--top-k must be a positive integer");
  expectFailure(process.execPath, [CLI, "search", ".", "q", "--depth", "full"], "--depth must be abstract or packet");
  expectFailure(process.execPath, [CLI, "install", path.join(ARTIFACTS_ROOT, "does-not-exist")], "Target directory does not exist");
  const help = wiki(["--help"]).stdout;
  for (const expected of ["schema-report", "search [target]", "--keep-warm", "wiki-kit mcp"]) {
    assert(help.includes(expected), `usage does not document ${expected}`);
  }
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
  assert(manifest.publishConfig?.access === "public", "scoped package must publish with public access");
  assert(!manifest.dependencies || Object.keys(manifest.dependencies).length === 0, "the runner and installer must stay dependency-free so npx starts fast");

  // APM layout: skills/<name>/SKILL.md plus one MCP definition that tracks the release.
  const apm = YAML.parse(fs.readFileSync(path.join(ROOT, "apm.yml"), "utf8"));
  assert(apm.version === manifest.version, "apm.yml version differs from package.json");
  const apmServer = apm.dependencies?.mcp?.find(server => server.name === "wiki-manager");
  assert(apmServer?.command === "npx" && JSON.stringify(apmServer.args) === JSON.stringify(EXPECTED_ARGS), "apm.yml wiki-manager entry must be the pinned npx launcher");
  const skill = fs.readFileSync(path.join(ROOT, "skills", "wiki", "SKILL.md"), "utf8");
  const skillMeta = YAML.parse(skill.match(/^---\r?\n([\s\S]*?)\r?\n---/)[1]);
  assert(skillMeta.name === "wiki", "skills/wiki/SKILL.md frontmatter name must match its folder for APM");
  assert(skillMeta.description.includes("wiki/") && skillMeta.description.includes("wiki_*"), "skill description must trigger without AGENTS.md");
}

function main() {
  // Installer/package behavior only; DSH runtime and live Docker checks have
  // dedicated verify-dsh-mcp.js and verify-runner.js entrypoints.
  const scenarios = [
    ["release contracts and repository isolation", verifyContracts],
    ["fresh install, idempotent update and doctor", verifyFreshInstall],
    ["user configuration preservation and idempotent updates", verifyMergedInstall],
    ["skip-root installs only the skill", verifySkipRoot],
    ["status and doctor diagnostics, malformed configs untouched", verifyDiagnostics],
    ["Claude Code startup timeout merges without overwriting user settings", verifyClaudeSettingsMerge],
    ["static MCP manifest matches the service tools", verifyManifestMatchesService],
    ["wiki-kit mcp answers the host handshake while Docker is unreachable", verifyMcpCommand],
    ["CLI validation commands", verifyCliCommands],
    ["migration from older installs and retired AGENTS.md text", verifyLegacyMigration],
    ["docker provisioning is optional and non-fatal", verifyDockerProvisioning],
    ["published package assets and APM layout", verifyPublishedPackage],
  ];
  for (const [name, verify] of scenarios) {
    verify();
    console.log(`verify: ${name}: ok`);
  }
  console.log("verify: ok");
}

main();
