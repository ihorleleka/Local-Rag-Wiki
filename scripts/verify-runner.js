#!/usr/bin/env node

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SCRATCH_ROOT = path.join(ROOT, ".artifacts", "verify-runner");
const RUNNER_PATH = path.join(ROOT, "runtime", "run-wiki-manager.mcp.js");
const CONTAINER_NAME = `wiki-kit-runner-test-${process.pid}`;
const KB_VOLUME = `${CONTAINER_NAME}-kb-data`;
const HF_CACHE_VOLUME = `${CONTAINER_NAME}-hf-cache`;
// Stay within the runner contract's 32-character container-name limit.
const FAILURE_CONTAINER_NAME = `${CONTAINER_NAME}-bad`;
const FAILURE_KB_VOLUME = `${FAILURE_CONTAINER_NAME}-kb-data`;
const TIMEOUT_MS = 120000;
// One command at a time, above the CLI's own 200 s limit for starting a container.
const COMMAND_TIMEOUT_MS = 240000;
// Far above a normal run of two to three minutes.
const TIME_LIMIT_MS = 15 * 60 * 1000;
let currentStep = "setup";
const { DEFAULT_IMAGE } = require(path.join(
  ROOT,
  "runtime",
  "wiki-manager-contract.js"
));
const TEST_ENV = {
  ...process.env,
  KB_IMAGE: process.env.KB_IMAGE || DEFAULT_IMAGE,
  KB_WORKSPACE_ROOT: SCRATCH_ROOT,
  KB_CONTAINER_NAME: CONTAINER_NAME,
  KB_VOLUME,
  HF_CACHE_VOLUME,
  // Set to a non-default value so the run proves it reaches the container.
  KB_RESOURCE_PAGE_SIZE: "75",
  // No runner under test asks npm for a newer version.
  KB_UPDATE_CHECK: "0",
};

function fail(message, details = "") {
  throw new Error(`${message}${details ? `\n${details}` : ""}`);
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
    fail(
      `${command} ${args.join(" ")} ${result.error ? `failed: ${result.error.message}` : `exited with ${result.status}`}`,
      `${result.stdout || ""}${result.stderr || ""}`.trim()
    );
  }
  return result.stdout.trim();
}

const children = new Set();
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Everything this run may have created carries its name prefix.
function listLeftovers() {
  const list = (args) =>
    run("docker", args).split(/\s+/).filter((name) => name === CONTAINER_NAME || name.startsWith(`${CONTAINER_NAME}-`));
  return {
    containers: list(["ps", "-a", "--filter", `name=${CONTAINER_NAME}`, "--format", "{{.Names}}"]),
    volumes: list(["volume", "ls", "--filter", `name=${CONTAINER_NAME}`, "--format", "{{.Name}}"]),
  };
}

// Removes this run's containers and volumes and fails when something stays. A
// runner that was killed may leave a `docker run` behind that finishes later, so
// the check has to come out clean twice.
function cleanup() {
  for (const child of children) child.kill("SIGKILL");
  let clean = 0;
  for (let attempt = 0; attempt < 20 && clean < 2; attempt += 1) {
    if (attempt > 0) pause(500);
    const { containers, volumes } = listLeftovers();
    clean = containers.length + volumes.length === 0 ? clean + 1 : 0;
    const quiet = { cwd: ROOT, stdio: "ignore", windowsHide: true, timeout: 60000 };
    if (containers.length) spawnSync("docker", ["rm", "-f", ...containers], quiet);
    if (volumes.length) spawnSync("docker", ["volume", "rm", ...volumes], quiet);
  }
  if (clean < 2) fail("Could not remove this run's containers and volumes", JSON.stringify(listLeftovers()));
}

function prepareInstall() {
  fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true });
  fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
  run(process.execPath, [
    path.join(ROOT, "bin", "wiki-kit.js"),
    "install",
    SCRATCH_ROOT,
    "--force",
    "--skip-docker",
  ]);
  // The installer leaves wiki/ to the container; the startup probe needs it now.
  fs.mkdirSync(path.join(SCRATCH_ROOT, "wiki"), { recursive: true });
}

function assertNetworkExposureGuard() {
  const result = spawnSync(process.execPath, [RUNNER_PATH], {
    cwd: SCRATCH_ROOT,
    env: {
      ...TEST_ENV,
      KB_BIND_ADDRESS: "0.0.0.0",
      KB_ALLOW_NETWORK_EXPOSURE: "",
    },
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
  });
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  if (result.status === 0 || !output.includes("Refusing to publish")) {
    fail("Runner did not reject non-loopback binding without explicit opt-in", output.trim());
  }
}

function assertDockerUnavailableFailsClearly() {
  const unavailableDockerHost = process.platform === "win32"
    ? "npipe:////./pipe/wiki-kit-docker-unavailable"
    : "unix:///tmp/wiki-kit-docker-unavailable.sock";
  const result = spawnSync(process.execPath, [RUNNER_PATH], {
    cwd: SCRATCH_ROOT,
    env: {
      ...TEST_ENV,
      DOCKER_HOST: unavailableDockerHost,
      KB_LAZY_INIT: "0",
      KB_DOCKER_DAEMON_TIMEOUT_MS: "10000",
    },
    input: `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "docker-unavailable-verifier", version: "1.0.0" },
      },
    })}\n`,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
    timeout: 30000,
  });
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  if (
    result.status === 0 ||
    !output.includes("Docker Desktop's Linux engine is unavailable") ||
    !output.includes("wiki-manager will retry automatically")
  ) {
    fail("Docker-unavailable startup did not provide recovery guidance", output.trim());
  }
}

function assertUnhealthyStartupFailsClearly() {
  fs.writeFileSync(
    path.join(SCRATCH_ROOT, "wiki", "startup-failure-probe.md"),
    "# Startup failure probe\n\nThis forces embedding-model initialization.\n",
    "utf8"
  );
  const result = spawnSync(process.execPath, [RUNNER_PATH], {
    cwd: SCRATCH_ROOT,
    env: {
      ...TEST_ENV,
      KB_CONTAINER_NAME: FAILURE_CONTAINER_NAME,
      KB_VOLUME: FAILURE_KB_VOLUME,
      KB_EMBEDDING_MODEL: "invalid-model-for-wiki-kit-startup-verification",
      KB_LAZY_INIT: "0",
      KB_HEALTH_TIMEOUT_MS: "1500",
    },
    input: `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "unhealthy-startup-verifier", version: "1.0.0" },
      },
    })}\n`,
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
    timeout: 30000,
  });
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  if (
    result.status === 0 ||
    !output.includes("did not become healthy within 1500ms")
  ) {
    fail("Unhealthy startup did not fail with the actionable timeout error", output.trim());
  }
  spawnSync("docker", ["rm", "-f", FAILURE_CONTAINER_NAME], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: "ignore",
    windowsHide: true,
  });
}

function inspectBinding() {
  return JSON.parse(
    run("docker", [
      "inspect",
      CONTAINER_NAME,
      "--format",
      "{{json (index (index .NetworkSettings.Ports \"1111/tcp\") 0)}}",
    ])
  );
}

function assertRepositoryMountIsReadOnly() {
  const mounts = JSON.parse(
    run("docker", ["inspect", CONTAINER_NAME, "--format", "{{json .Mounts}}"])
  );
  const repositoryMount = mounts.find((mount) => mount.Destination === "/repository");
  if (!repositoryMount || repositoryMount.Type !== "bind" || repositoryMount.RW !== false) {
    fail("Expected /repository to be a read-only bind mount", JSON.stringify(mounts));
  }
}

function inspectContainer() {
  return JSON.parse(run("docker", ["inspect", CONTAINER_NAME]))[0];
}

function assertCrashDumpLimits() {
  const { HostConfig: config } = inspectContainer();
  const core = config.Ulimits?.find((limit) => limit.Name === "core");
  if (!core || core.Soft !== 0 || core.Hard !== 0) {
    fail("Expected HostConfig.Ulimits to disable soft and hard core dumps", JSON.stringify(config.Ulimits));
  }
  if (config.Memory !== 0 || config.MemoryReservation !== 0 || config.MemorySwap !== 0) {
    fail("Runner must not impose default memory limits", JSON.stringify(config));
  }
}

function assertServiceSettingsForwarded() {
  const env = inspectContainer().Config.Env || [];
  if (!env.includes("KB_RESOURCE_PAGE_SIZE=75")) {
    fail("KB_RESOURCE_PAGE_SIZE from the client environment did not reach the container", JSON.stringify(env));
  }
}

function assertContainerRunning() {
  const running = run("docker", [
    "inspect",
    CONTAINER_NAME,
    "--format",
    "{{.State.Running}}",
  ]);
  if (running !== "true") fail(`Expected ${CONTAINER_NAME} to be running`);
}

function createClient(name, mode = "ndjson", extraEnv = {}) {
  const child = spawn(process.execPath, [RUNNER_PATH], {
    cwd: extraEnv.KB_WORKSPACE_ROOT || SCRATCH_ROOT,
    env: { ...TEST_ENV, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  children.add(child);
  let stderr = "";
  let stdoutBuffer = "";
  const pending = new Map();
  const notifications = [];

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    while (true) {
      let line = "";
      if (mode === "framed") {
        const marker = stdoutBuffer.indexOf("\r\n\r\n");
        if (marker === -1) break;
        const header = stdoutBuffer.slice(0, marker);
        const length = Number(header.match(/content-length:\s*(\d+)/i)?.[1]);
        if (!Number.isFinite(length) || stdoutBuffer.length < marker + 4 + length) break;
        line = stdoutBuffer.slice(marker + 4, marker + 4 + length);
        stdoutBuffer = stdoutBuffer.slice(marker + 4 + length);
      } else {
        if (!stdoutBuffer.includes("\n")) break;
        const newline = stdoutBuffer.indexOf("\n");
        line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
      }
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.method && message.id === undefined) {
        notifications.push(message);
        continue;
      }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      clearTimeout(waiter.timeout);
      pending.delete(message.id);
      waiter.resolve(message);
    }
  });

  let exitCode = null;
  child.on("exit", (code) => {
    exitCode = code;
    children.delete(child);
    for (const [id, waiter] of pending) {
      clearTimeout(waiter.timeout);
      waiter.reject(new Error(`${name} exited with ${code} waiting for response ${id}\n${stderr}`));
    }
    pending.clear();
  });

  function send(message) {
    const json = JSON.stringify(message);
    if (mode === "framed") {
      child.stdin.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
    } else {
      child.stdin.write(`${json}\n`);
    }
  }

  function request(id, method, params = {}) {
    const response = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${name} timed out waiting for ${method}\n${stderr}`));
      }, TIMEOUT_MS);
      pending.set(id, { resolve, reject, timeout });
    });
    send({ jsonrpc: "2.0", id, method, params });
    return response;
  }

  async function initialize() {
    const response = await request(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name, version: "1.0.0" },
    });
    if (!response.result?.serverInfo) {
      fail(`${name} initialize response did not include serverInfo`, JSON.stringify(response));
    }
    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  }

  async function close() {
    if (exitCode !== null) return;
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        resolve();
      }, 5000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (exitCode !== 0) fail(`${name} exited with ${exitCode}`, stderr);
  }

  return { request, initialize, close, notifications };
}

function assertToolCallSucceeded(response, toolName) {
  if (response.error || !response.result || response.result.isError) {
    fail(`${toolName} failed`, JSON.stringify(response));
  }
}

async function waitForNotification(client, method, uri, timeoutMs = 20000) {
  const matches = (n) => n.method === method && (uri === undefined || n.params?.uri === uri);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const index = client.notifications.findIndex(matches);
    if (index !== -1) return client.notifications.splice(index, 1)[0];
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  fail(
    `No ${method}${uri ? ` for ${uri}` : ""} within ${timeoutMs}ms`,
    JSON.stringify(client.notifications)
  );
}

async function listResourceUris(client, nextId) {
  const uris = [];
  let cursor;
  do {
    const response = await client.request(nextId(), "resources/list", cursor ? { cursor } : {});
    if (response.error || !Array.isArray(response.result?.resources)) {
      fail("resources/list failed", JSON.stringify(response));
    }
    uris.push(...response.result.resources.map((resource) => resource.uri));
    cursor = response.result.nextCursor;
  } while (cursor);
  return uris;
}

async function assertResourceRefresh() {
  const noticeUri = "wiki://notes/refresh-check.md";
  const client = createClient("wiki-kit-runner-verifier-notices", "ndjson", {
    KB_CHANGE_POLL_MS: "500",
  });
  let id = 1;
  const nextId = () => ++id;
  const call = async (name, args) => {
    const response = await client.request(nextId(), "tools/call", { name, arguments: args });
    assertToolCallSucceeded(response, name);
  };
  const subscribe = async (uri) => {
    const response = await client.request(nextId(), "resources/subscribe", { uri });
    if (response.error) fail(`resources/subscribe ${uri} failed`, JSON.stringify(response));
  };
  try {
    await client.initialize();
    // Make sure the service is ready (and the bridge's baseline poll has run).
    await call("wiki_tree", {});
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if ((await listResourceUris(client, nextId)).includes(noticeUri)) {
      fail("refresh-check.md existed before the refresh check");
    }
    await subscribe("wiki://tree");
    const today = new Date().toISOString().slice(0, 10);
    await call("wiki_write", {
      path: "refresh-check.md",
      content: [
        "---",
        "id: refresh-check",
        "kind: reference",
        "scope: project-specific",
        "status: active",
        `last_verified: ${today}`,
        "---",
        "# Refresh check",
        "",
        "## Use this when",
        "Verifying resource change notices.",
        "",
        "## Summary",
        "Temporary note for the runner verifier.",
        "",
        "## Key facts",
        "- Created by verify-runner.",
        "",
        "## Evidence",
        "- scripts/verify-runner.js",
        "",
        "## Retrieval hints",
        "refresh check",
        "",
      ].join("\n"),
    });
    await waitForNotification(client, "notifications/resources/list_changed");
    await waitForNotification(client, "notifications/resources/updated", "wiki://tree");
    if (!(await listResourceUris(client, nextId)).includes(noticeUri)) {
      fail(`resources/list did not include ${noticeUri} after wiki_write`);
    }
    await subscribe(noticeUri);
    await call("wiki_edit", {
      path: "refresh-check.md",
      old_text: "Created by verify-runner.",
      new_text: "Edited by verify-runner.",
    });
    await waitForNotification(client, "notifications/resources/updated", noticeUri);
    await call("wiki_delete", { path: "refresh-check.md" });
    await waitForNotification(client, "notifications/resources/list_changed");
    if ((await listResourceUris(client, nextId)).includes(noticeUri)) {
      fail(`resources/list still included ${noticeUri} after wiki_delete`);
    }
  } finally {
    await client.close().catch(() => {});
  }
}

function graphNote(id, relationLines, appliesTo) {
  const today = new Date().toISOString().slice(0, 10);
  return [
    "---",
    `id: ${id}`,
    "kind: reference",
    "scope: project-specific",
    "status: active",
    `last_verified: ${today}`,
    ...(appliesTo ? ["applies_to:", `  - ${appliesTo}`] : []),
    ...(relationLines.length ? ["relations:", ...relationLines.map((line) => `  - ${line}`)] : []),
    "---",
    `# ${id}`,
    "",
    "## Use this when",
    "Verifying the knowledge graph.",
    "",
    "## Summary",
    "Temporary note for the runner verifier.",
    "",
    "## Key facts",
    "- Created by verify-runner.",
    "",
    "## Evidence",
    "- scripts/verify-runner.js",
    "",
    "## Retrieval hints",
    "graph check",
    "",
  ].join("\n");
}

async function assertGraph() {
  const client = createClient("wiki-kit-runner-verifier-graph", "ndjson", {
    KB_CHANGE_POLL_MS: "500",
  });
  let id = 1;
  const nextId = () => ++id;
  const call = async (name, args) => {
    const response = await client.request(nextId(), "tools/call", { name, arguments: args });
    assertToolCallSucceeded(response, name);
    return response;
  };
  const readGraph = async () => {
    const response = await client.request(nextId(), "resources/read", { uri: "wiki://graph" });
    const text = response.result?.contents?.[0]?.text;
    if (response.error || !text) fail("resources/read wiki://graph failed", JSON.stringify(response));
    return JSON.parse(text);
  };
  const created = [];
  try {
    await client.initialize();
    await call("wiki_tree", {});
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const response = await client.request(nextId(), "resources/subscribe", { uri: "wiki://graph" });
    if (response.error) fail("resources/subscribe wiki://graph failed", JSON.stringify(response));

    created.push("graph-check-b.md");
    await call("wiki_write", { path: "graph-check-b.md", content: graphNote("graph-check-b", [], "graph-check-entity") });
    await waitForNotification(client, "notifications/resources/updated", "wiki://graph");
    created.push("graph-check-a.md");
    await call("wiki_write", {
      path: "graph-check-a.md",
      content: graphNote("graph-check-a", ["depends_on: graph-check-b", "owns: graph-check-entity"]),
    });
    await waitForNotification(client, "notifications/resources/updated", "wiki://graph");

    const graph = await readGraph();
    for (const key of ["nodes", "edges", "dangling", "counts"]) {
      if (!(key in graph)) fail(`wiki://graph did not include ${key}`, JSON.stringify(graph));
    }
    const hasEdge = (type, target, targetType) =>
      graph.edges.some(
        (edge) =>
          edge.source === "graph-check-a.md" &&
          edge.type === type &&
          edge.target === target &&
          edge.target_type === targetType
      );
    if (!hasEdge("depends_on", "graph-check-b.md", "note")) {
      fail("wiki://graph is missing the depends_on edge", JSON.stringify(graph.edges));
    }
    if (!hasEdge("owns", "graph-check-entity", "entity")) {
      fail("wiki://graph is missing the owns edge to the entity", JSON.stringify(graph.edges));
    }

    const searched = await call("wiki_search", { query: "graph check temporary note", top_k: 10, relations: true });
    const payload =
      searched.result.structuredContent ?? JSON.parse(searched.result.content?.[0]?.text ?? "{}");
    const item = (payload.results ?? []).find((result) => result.source === "graph-check-a.md");
    const out = item?.relations?.out ?? [];
    if (!out.some((edge) => edge.type === "depends_on" && edge.target === "graph-check-b.md")) {
      fail("wiki_search relations did not include the depends_on edge", JSON.stringify(payload).slice(0, 2000));
    }

    client.notifications.length = 0;
    await call("wiki_edit", {
      path: "graph-check-a.md",
      old_text: "Created by verify-runner.",
      new_text: "Edited by verify-runner.",
    });
    await waitForNotification(client, "notifications/resources/updated", "wiki://graph");
  } finally {
    for (const path of created.reverse()) {
      await call("wiki_delete", { path }).catch(() => {});
    }
    await client.close().catch(() => {});
  }
}

function verifyNote(id, anchor) {
  const placeholder = "- scripts/verify-runner.js";
  const note = graphNote(id, [], undefined);
  if (!note.includes(placeholder)) fail(`graphNote no longer contains the evidence line '${placeholder}'`);
  const text = note.replace(placeholder, `- ${anchor}`);
  if (!text.includes(`- ${anchor}`)) fail(`verifyNote did not anchor the note at ${anchor}`, text);
  return text;
}

// wiki_verify writes the verification block at git HEAD, so the scratch
// repository must be a git checkout with the anchor committed.
function initScratchGitRepo(anchor, repository = SCRATCH_ROOT) {
  const file = path.join(repository, anchor);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "anchor v1\n", "utf8");
  const git = (cwd, ...args) =>
    run("git", ["-c", "user.name=verify", "-c", "user.email=verify@example.invalid", ...args], { cwd });
  git(repository, "init", "-q");
  git(repository, "add", anchor);
  git(repository, "commit", "-q", "-m", "anchor");
  return git;
}

async function assertVerification() {
  const anchor = "verify-anchor/anchor.txt";
  initScratchGitRepo(anchor);
  const client = createClient("wiki-kit-runner-verifier-verify", "ndjson", {
    KB_CHANGE_POLL_MS: "500",
  });
  let id = 1;
  const nextId = () => ++id;
  const call = async (name, args) => {
    const response = await client.request(nextId(), "tools/call", { name, arguments: args });
    assertToolCallSucceeded(response, name);
    return response;
  };
  const readQueue = async () => {
    const response = await client.request(nextId(), "resources/read", { uri: "wiki://verification" });
    const text = response.result?.contents?.[0]?.text;
    if (response.error || !text) fail("resources/read wiki://verification failed", JSON.stringify(response));
    return JSON.parse(text);
  };
  const created = [];
  try {
    await client.initialize();
    await call("wiki_tree", {});
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const subscribed = await client.request(nextId(), "resources/subscribe", { uri: "wiki://notes/verify-check.md" });
    if (subscribed.error) fail("resources/subscribe verify-check.md failed", JSON.stringify(subscribed));

    created.push("verify-check.md");
    await call("wiki_write", { path: "verify-check.md", content: verifyNote("verify-check", anchor) });
    await waitForNotification(client, "notifications/resources/updated", "wiki://notes/verify-check.md");

    const confirmed = await call("wiki_verify", {
      path: "verify-check.md",
      result: "confirmed",
      scope: "runner verifier",
    });
    const outcome =
      confirmed.result.structuredContent ?? JSON.parse(confirmed.result.content?.[0]?.text ?? "{}");
    if (outcome.status === "conflict") fail("wiki_verify reported a conflict", JSON.stringify(outcome));
    await waitForNotification(client, "notifications/resources/updated", "wiki://notes/verify-check.md");

    const queue = await readQueue();
    if (!Array.isArray(queue.queue) || !queue.counts) {
      fail("wiki://verification did not include queue and counts", JSON.stringify(queue));
    }
    if (queue.queue.some((entry) => entry.path === "verify-check.md")) {
      fail("A confirmed note with unchanged evidence was queued", JSON.stringify(queue.queue));
    }

    const invalid = await client.request(nextId(), "tools/call", {
      name: "wiki_verify",
      arguments: { path: "verify-check.md", result: "maybe", scope: "runner verifier" },
    });
    if (!invalid.error && !invalid.result?.isError) {
      fail("wiki_verify accepted result 'maybe'", JSON.stringify(invalid));
    }
  } finally {
    for (const created_path of created.reverse()) {
      await call("wiki_delete", { path: created_path }).catch(() => {});
    }
    await client.close().catch(() => {});
  }
}

// Several clients that open the same repository at the same moment must end up in
// one container: created once, never removed, and every call answered. The last
// round holds the critical moment open: the container exists but does not run yet.
async function assertConcurrentColdStarts(rounds) {
  const watcher = spawn("docker", [
    "events", "--filter", "type=container", "--filter", `container=${CONTAINER_NAME}`,
    "--filter", "event=create", "--filter", "event=destroy", "--format", "{{.Action}} {{.Actor.ID}}",
  ], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  children.add(watcher);
  let events = "";
  watcher.stdout.on("data", (chunk) => { events += chunk; });
  const settle = (ms = 1000) => new Promise((resolve) => setTimeout(resolve, ms));
  const callAll = (clients) => Promise.all(clients.map(async (client) => {
    await client.initialize();
    assertToolCallSucceeded(
      await client.request(2, "tools/call", { name: "wiki_tree", arguments: {} }),
      `wiki_tree of ${clients.length} concurrent clients`
    );
  }));
  const assertOneContainer = async (label) => {
    await settle();
    const actions = events.trim().split("\n").map((line) => line.split(" ")[0]);
    if (actions.join() !== "create") fail(`${label} did not share one container`, events);
  };
  let container;
  try {
    await settle();
    for (const count of [2, 3]) {
      for (let round = 1; round <= rounds; round += 1) {
        events = "";
        const clients = Array.from({ length: count }, (_, i) => createClient(`race-${count}-${round}-${i}`));
        try {
          await callAll(clients);
          await assertOneContainer(`${count} concurrent cold starts (round ${round})`);
          container = inspectContainer();
        } finally {
          await Promise.all(clients.map((client) => client.close().catch(() => {})));
          run("docker", ["rm", "-f", CONTAINER_NAME]);
          await settle();
        }
      }
    }

    events = "";
    const { Binds, PortBindings } = container.HostConfig;
    const [{ HostIp, HostPort }] = PortBindings["1111/tcp"];
    run("docker", [
      "create", "--name", CONTAINER_NAME, "-p", `${HostIp}:${HostPort}:1111`,
      ...Binds.flatMap((bind) => ["-v", bind]),
      ...container.Config.Env.flatMap((entry) => ["-e", entry]),
      container.Config.Image,
    ]);
    const clients = ["a", "b"].map((name) => createClient(`race-created-${name}`));
    try {
      const calls = callAll(clients);
      calls.catch(() => {}); // reported below, after the start
      await settle(4000);
      run("docker", ["start", CONTAINER_NAME]);
      await calls;
      await assertOneContainer("Clients that found a container being started");
    } finally {
      await Promise.all(clients.map((client) => client.close().catch(() => {})));
      run("docker", ["rm", "-f", CONTAINER_NAME]);
    }
  } finally {
    watcher.kill();
    children.delete(watcher);
  }
}

// In a worktree .git is a file that points outside the mounted checkout. The
// service must still read the worktree's own HEAD.
async function assertWorktreeVerification() {
  const base = `${SCRATCH_ROOT}-worktree`;
  const repository = path.join(base, "main");
  const worktree = path.join(base, "linked");
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const git = initScratchGitRepo("src/anchor.txt", repository);
  git(repository, "worktree", "add", "-q", "-b", "linked", worktree);
  git(worktree, "commit", "-q", "--allow-empty", "-m", "only in the worktree");
  const head = git(worktree, "rev-parse", "HEAD");
  const client = createClient("wiki-kit-runner-verifier-worktree", "ndjson", { KB_WORKSPACE_ROOT: worktree });
  let id = 1;
  const call = async (name, args) => {
    id += 1;
    const response = await client.request(id, "tools/call", { name, arguments: args });
    assertToolCallSucceeded(response, name);
  };
  try {
    await client.initialize();
    await call("wiki_write", { path: "worktree-check.md", content: verifyNote("worktree-check", "src/*.txt") });
    await call("wiki_verify", { path: "worktree-check.md", result: "confirmed", scope: "runner verifier" });
    const note = fs.readFileSync(path.join(worktree, "wiki", "worktree-check.md"), "utf8");
    if (!note.includes(head)) fail(`wiki_verify in a worktree did not record its HEAD ${head}`, note);
    const mounts = inspectContainer().Mounts;
    if (mounts.find((mount) => mount.Destination === "/repository-git")?.RW !== false) {
      fail("Expected the worktree's git directory to be mounted read-only", JSON.stringify(mounts));
    }
    if (git(worktree, "status", "--porcelain", "--", "src")) fail("The service changed the worktree's git state");
  } finally {
    await client.close().catch(() => {});
    run("docker", ["rm", "-f", CONTAINER_NAME]);
  }
}

async function main() {
  cleanup();
  prepareInstall();
  assertNetworkExposureGuard();
  assertDockerUnavailableFailsClearly();
  currentStep = "unhealthy startup";
  assertUnhealthyStartupFailsClearly();
  currentStep = "concurrent cold starts";
  await assertConcurrentColdStarts(2);
  currentStep = "handshake, tools, status and doctor";

  const clientA = createClient("wiki-kit-runner-verifier-a");
  const clientB = createClient("wiki-kit-runner-verifier-b");
  const framedClient = createClient("wiki-kit-runner-verifier-framed", "framed");

  try {
    // Both clients initialize concurrently against a repository with no container.
    const initializationStarted = Date.now();
    await Promise.all([clientA.initialize(), clientB.initialize()]);
    const handshakeSeconds = (Date.now() - initializationStarted) / 1000;
    // The runner answers initialize from its static manifest, so a cold start
    // never depends on the host's MCP startup timeout (Claude Code: 30 s).
    if (handshakeSeconds >= 5) {
      fail(`Cold handshake took ${handshakeSeconds.toFixed(2)}s; initialize must not wait for the container`);
    }
    const earlyTools = await clientA.request(5, "tools/list");
    if (!earlyTools.result?.tools?.some((tool) => tool.name === "wiki_search")) {
      fail("Static tools/list did not include wiki_search", JSON.stringify(earlyTools));
    }
    // The first tool call is queued until the container is healthy.
    const warmStarted = Date.now();
    const firstCall = await clientA.request(2, "tools/call", { name: "wiki_tree", arguments: {} });
    assertToolCallSucceeded(firstCall, "first (queued) wiki_tree");
    const coldInitializationSeconds = (Date.now() - warmStarted) / 1000;
    if (coldInitializationSeconds >= 100) {
      fail(`Cold warm-up took ${coldInitializationSeconds.toFixed(2)}s, exceeding the warm-up deadline`);
    }

    const binding = inspectBinding();
    if (binding.HostIp !== "127.0.0.1") {
      fail(`Expected Docker HostIp 127.0.0.1, received ${binding.HostIp || "<empty>"}`);
    }
    assertRepositoryMountIsReadOnly();
    assertCrashDumpLimits();
    assertServiceSettingsForwarded();
    const originalContainerId = inspectContainer().Id;
    const status = run(
      process.execPath,
      [path.join(ROOT, "bin", "wiki-kit.js"), "status", SCRATCH_ROOT],
      { env: TEST_ENV }
    );
    if (!status.includes("Image configuration: override")) {
      fail("Wiki-Kit status did not identify explicit KB_IMAGE configuration");
    }
    if (!status.includes("Compatibility: current")) {
      fail("Wiki-Kit status did not classify the pinned running image as current", status);
    }
    const doctor = run(
      process.execPath,
      [path.join(ROOT, "bin", "wiki-kit.js"), "doctor", SCRATCH_ROOT, "--live"],
      { env: TEST_ENV }
    );
    for (const expected of [
      "[ok] Docker daemon is reachable",
      "[ok] container is bound to loopback",
      "[ok] service, index schema, and MCP tool contract are compatible",
      "[ok] service health endpoint is ready",
      "[ok] MCP handshake and read-only tool call succeed",
    ]) {
      if (!doctor.includes(expected)) fail(`Live doctor did not report ${expected}`, doctor);
    }

    await framedClient.initialize();
    const framedTools = await framedClient.request(2, "tools/list");
    if (!Array.isArray(framedTools.result?.tools) || framedTools.result.tools.length === 0) {
      fail("Framed MCP tools/list returned no tools", JSON.stringify(framedTools));
    }
    await framedClient.close();

    await clientA.close();
    assertContainerRunning();

    const tools = await clientB.request(2, "tools/list");
    if (!Array.isArray(tools.result?.tools) || tools.result.tools.length === 0) {
      fail("MCP tools/list returned no tools", JSON.stringify(tools));
    }
    const toolNames = new Set(tools.result.tools.map((tool) => tool.name));
    for (const required of ["wiki_tree", "wiki_search"]) {
      if (!toolNames.has(required)) fail(`MCP tools/list did not include ${required}`);
    }

    const listResult = await clientB.request(3, "tools/call", {
      name: "wiki_tree",
      arguments: {},
    });
    assertToolCallSucceeded(listResult, "wiki_tree");

    const searchResult = await clientB.request(4, "tools/call", {
      name: "wiki_search",
      arguments: { query: "wiki-kit multi-client lifecycle verification" },
    });
    assertToolCallSucceeded(searchResult, "wiki_search");

    await clientB.close();
    assertContainerRunning();

    currentStep = "resource notices";
    await assertResourceRefresh();
    currentStep = "graph";
    await assertGraph();
    currentStep = "verification";
    await assertVerification();
    currentStep = "lifecycle commands";
    assertContainerRunning();

    if (inspectContainer().Id !== originalContainerId) {
      fail("Runner recreated the healthy shared container while attaching clients");
    }
    const lifecycleArgs = [path.join(ROOT, "bin", "wiki-kit.js")];
    run("docker", ["stop", CONTAINER_NAME]);
    run(process.execPath, [...lifecycleArgs, "start", SCRATCH_ROOT], { env: TEST_ENV });
    assertContainerRunning();
    assertCrashDumpLimits();
    run(process.execPath, [...lifecycleArgs, "restart", SCRATCH_ROOT], { env: TEST_ENV });
    assertContainerRunning();
    assertCrashDumpLimits();
    run(process.execPath, [...lifecycleArgs, "stop", SCRATCH_ROOT], { env: TEST_ENV });
    const remaining = spawnSync("docker", ["inspect", CONTAINER_NAME], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "pipe",
      windowsHide: true,
    });
    if (remaining.status === 0) fail("wiki-kit stop left the repository container present");

    currentStep = "worktree";
    await assertWorktreeVerification();
    currentStep = "cleanup";

    console.log(
      `verify-runner: ok (${binding.HostIp}:${binding.HostPort}, handshake ${handshakeSeconds.toFixed(2)}s, cold warm-up ${coldInitializationSeconds.toFixed(2)}s, two clients, concurrent cold starts, worktree, resource refresh notices, verification, lifecycle commands)`
    );
  } finally {
    await clientA.close().catch(() => {});
    await clientB.close().catch(() => {});
    await framedClient.close().catch(() => {});
    cleanup();
  }
}

function cleanupAndExit(code) {
  try {
    cleanup();
  } catch (error) {
    console.error(`verify-runner: ${error.message}`);
  }
  process.exit(code);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => cleanupAndExit(130));

const limit = setTimeout(() => {
  console.error(`verify-runner: time limit of ${TIME_LIMIT_MS / 1000}s reached during: ${currentStep}`);
  cleanupAndExit(1);
}, TIME_LIMIT_MS);

main().then(() => {
  clearTimeout(limit);
  // main() cleaned up. End even if something it used is still open.
  setTimeout(() => process.exit(0), 2000).unref();
}, (error) => {
  console.error(`verify-runner: failed during ${currentStep}: ${error.message}`);
  cleanupAndExit(1);
});

