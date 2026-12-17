#!/usr/bin/env node

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const http = require("http");
const net = require("net");
const { StringDecoder } = require("string_decoder");
const {
  DEFAULT_IMAGE,
  canonicalRepositoryRoot,
  deriveResourceNames,
} = require("./wiki-manager-contract");
const manifest = require("./wiki-manager-manifest");

// The repository is the directory the MCP client starts the server in. The runner
// ships inside the npm package, so its own location says nothing about the repo.
const ROOT = path.resolve(process.env.KB_WORKSPACE_ROOT || process.cwd());
// Docker image (and tag) that provides the kb-service MCP knowledge service.
const IMAGE = process.env.KB_IMAGE || DEFAULT_IMAGE;
const MIN_PORT = 1111;
const MAX_PORT = 9999;
const CONTAINER_PORT = 1111;
const DEFAULT_BIND_ADDRESS = "127.0.0.1";
// Host address the container port binds to; loopback by default for safety.
const KB_BIND_ADDRESS = (process.env.KB_BIND_ADDRESS || DEFAULT_BIND_ADDRESS).trim();
// Explicit opt-in required to bind a non-loopback address (network exposure).
const ALLOW_NETWORK_EXPOSURE = ["1", "true"].includes(
  (process.env.KB_ALLOW_NETWORK_EXPOSURE || "").trim().toLowerCase()
);
const KB_WIKI_ROOT = "/workspace/wiki";
const KB_REPOSITORY_ROOT = "/repository";
const KB_ROOT = "/workspace/.kb";
// Service settings passed to the container only when the user sets them, so
// the service keeps its own defaults otherwise.
const OPTIONAL_SERVICE_ENV = [
  "KB_STALENESS_DAYS",
  "KB_STALENESS_KINDS",
  "KB_PENDING_MAX_DAYS",
  "KB_NOTE_MAX_LINES",
  "KB_RESOURCE_PAGE_SIZE",
];
const MODEL_CACHE_ROOT = "/root/.cache/chroma";
let kbVolume = null;
let modelCacheVolume = null;
// Local embedding model used to vectorize notes and queries for dense retrieval.
const KB_EMBEDDING_MODEL = process.env.KB_EMBEDDING_MODEL || "all-MiniLM-L6-v2";
// Max tokens per indexed chunk; larger keeps more context but coarsens retrieval.
const KB_CHUNK_TOKENS = process.env.KB_CHUNK_TOKENS || "220";
// Default number of results returned by a wiki_search call.
const KB_TOP_K = process.env.KB_TOP_K || "8";
// Minimum relevance score a result must clear to be returned (0..1).
const KB_MIN_RELEVANCE = process.env.KB_MIN_RELEVANCE || "0.35";
// Max evidence anchors inspected per note when checking freshness/drift.
const KB_EVIDENCE_MAX_ANCHORS = process.env.KB_EVIDENCE_MAX_ANCHORS || "12";
// How many neighbouring chunks to merge around a hit to restore local context.
const KB_MERGE_ADJACENT_WINDOW = process.env.KB_MERGE_ADJACENT_WINDOW || "1";
// Seconds between filesystem scans that reindex out-of-band note edits.
const KB_WATCH_INTERVAL_SECONDS = process.env.KB_WATCH_INTERVAL_SECONDS || "15";
// Enable BM25 lexical + dense hybrid retrieval; "0" falls back to dense-only.
const KB_HYBRID_SEARCH = process.env.KB_HYBRID_SEARCH || "1";
// Max lexical (BM25) candidates fetched before fusion with dense results.
const KB_LEXICAL_CANDIDATES = process.env.KB_LEXICAL_CANDIDATES || "50";
// Reciprocal-rank-fusion constant; larger flattens the weight of top ranks.
const KB_RRF_K = process.env.KB_RRF_K || "60";
// Weight of the dense (vector) signal when fusing hybrid search ranks.
const KB_DENSE_WEIGHT = process.env.KB_DENSE_WEIGHT || "1.0";
// Weight of the lexical (BM25) signal when fusing hybrid search ranks.
const KB_LEXICAL_WEIGHT = process.env.KB_LEXICAL_WEIGHT || "1.0";
// Min normalized BM25 score for a lexical-only hit to enter the pool (0..1).
const KB_LEXICAL_MIN_SCORE = process.env.KB_LEXICAL_MIN_SCORE || "0.35";
// Ranking penalty applied to notes whose evidence changed since verification.
const KB_EVIDENCE_CHANGED_PENALTY = process.env.KB_EVIDENCE_CHANGED_PENALTY || "0.05";
// Enable the optional ONNX cross-encoder reranker; "0" disables it.
const KB_RERANKER = process.env.KB_RERANKER || "0";
// Host directory holding the reranker model.onnx + tokenizer.json (mounted read-only).
const KB_RERANKER_MODEL_PATH = process.env.KB_RERANKER_MODEL_PATH || "";
// Number of top fused candidates the cross-encoder reranks before trimming to top_k.
const KB_RERANKER_TOP_N = process.env.KB_RERANKER_TOP_N || "20";
// When set (default), search for a free host port if the preferred one is taken.
const FIND_FREE_PORT =
  (process.env.KB_FIND_FREE_PORT || "1").trim().toLowerCase() !== "0";
const REQUEST_TIMEOUT_MS = 2500;
const READY_TIMEOUT_MS = 8000;
// Max time to wait for the container to report healthy on first start (ms).
// The runner pulls a missing image before the first start (see ensureImage);
// this covers the one-time ~80 MB embedding-model download plus index build on
// a slow connection.
const HEALTH_TIMEOUT_MS = parseTimeoutMs(
  process.env.KB_HEALTH_TIMEOUT_MS,
  120000,
  "KB_HEALTH_TIMEOUT_MS"
);
// Docker Desktop can expose the CLI before its Linux engine is ready. Wait a
// bounded interval so a normal Desktop startup does not fail the MCP bridge.
const DOCKER_DAEMON_TIMEOUT_MS = parseTimeoutMs(
  process.env.KB_DOCKER_DAEMON_TIMEOUT_MS,
  30000,
  "KB_DOCKER_DAEMON_TIMEOUT_MS"
);
// How long a tool call may wait for the background warm-up before it gets a
// "warming up" error. Keep it below the 120 s tool-call limits the generated
// Codex and DSH configurations use, so the caller sees our message, not a host timeout.
const WARMUP_TIMEOUT_MS = parseTimeoutMs(
  process.env.KB_WARMUP_TIMEOUT_MS,
  100000,
  "KB_WARMUP_TIMEOUT_MS"
);
// By default the runner answers initialize/tools/list immediately and starts the
// container in the background. KB_LAZY_INIT=0 restores the blocking startup.
const LAZY_INIT = !["0", "false", "no", "off"].includes(
  (process.env.KB_LAZY_INIT || "").trim().toLowerCase()
);
// Optional Docker restart policy for a container this runner creates, so it is
// already warm after a reboot (for example "unless-stopped"). Unset keeps Docker's "no".
const KB_RESTART_POLICY = (process.env.KB_RESTART_POLICY || "").trim();
const POLL_INTERVAL_MS = 500;
// How often the bridge asks the service for note changes to turn into resource
// notices (ms). 0 disables the poller.
const CHANGE_POLL_MS = parseTimeoutMs(
  process.env.KB_CHANGE_POLL_MS,
  3000,
  "KB_CHANGE_POLL_MS",
  { allowZero: true }
);
const CHANGE_FETCH_TIMEOUT_MS = 5000;

let shuttingDown = false;
let bridgeStarted = false;
let containerName = null;

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...options,
    });

    child.stdout?.on("data", (chunk) => process.stderr.write(chunk));
    child.stderr?.on("data", (chunk) => process.stderr.write(chunk));

    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${code}`));
    });

    child.on("error", reject);
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeUrls(port) {
  let host = KB_BIND_ADDRESS;
  if (host === "0.0.0.0") host = DEFAULT_BIND_ADDRESS;
  if (host === "::") host = "::1";
  if (host.includes(":")) host = `[${host}]`;
  return {
    mcpUrl: `http://${host}:${port}/mcp/`,
    healthUrl: `http://${host}:${port}/health`,
  };
}

function validateBindAddress() {
  if (!KB_BIND_ADDRESS) {
    throw new Error("KB_BIND_ADDRESS must not be empty.");
  }
  if ([DEFAULT_BIND_ADDRESS, "::1"].includes(KB_BIND_ADDRESS)) return;
  if (!ALLOW_NETWORK_EXPOSURE) {
    throw new Error(
      `Refusing to publish the unauthenticated wiki-manager MCP server on ${KB_BIND_ADDRESS}. ` +
        "Set KB_ALLOW_NETWORK_EXPOSURE=1 only if network exposure is intentional."
    );
  }
}

function dockerPublishArgument(port) {
  const address = KB_BIND_ADDRESS.includes(":")
    ? `[${KB_BIND_ADDRESS}]`
    : KB_BIND_ADDRESS;
  return `${address}:${port}:${CONTAINER_PORT}`;
}

function hashString(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function parsePort(raw) {
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_PORT || n > MAX_PORT) {
    throw new Error(`Invalid KB_PORT "${raw}". Expected ${MIN_PORT}-${MAX_PORT}.`);
  }
  return n;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function findFirstFreePort(startPort) {
  for (let port = startPort; port <= MAX_PORT; port += 1) {
    if (await isPortFree(port)) return port;
  }
  for (let port = MIN_PORT; port < startPort; port += 1) {
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No free port found in ${MIN_PORT}-${MAX_PORT}.`);
}

async function selectPort() {
  const override = parsePort(process.env.KB_PORT);
  if (override !== null) {
    if (FIND_FREE_PORT && !(await isPortFree(override))) {
      return findFirstFreePort(override + 1 <= MAX_PORT ? override + 1 : MIN_PORT);
    }
    return override;
  }

  const span = MAX_PORT - MIN_PORT + 1;
  const hash = hashString(ROOT);
  const preferred = MIN_PORT + (hash % span);

  if (!FIND_FREE_PORT || (await isPortFree(preferred))) {
    return preferred;
  }

  return findFirstFreePort(preferred + 1 <= MAX_PORT ? preferred + 1 : MIN_PORT);
}

async function getHttpStatus(url, options = {}) {
  const {
    acceptStatus = (statusCode) => statusCode === 200,
    headers,
    timeoutMs = REQUEST_TIMEOUT_MS,
  } = options;

  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const ok = acceptStatus(res.statusCode ?? 0);
      res.resume();
      if (ok) resolve();
      else reject(new Error(`HTTP ${res.statusCode}`));
    });

    req.on("error", reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error("timeout"));
    });
  });
}

async function getReadyHealth(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: REQUEST_TIMEOUT_MS }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try {
          const health = JSON.parse(body);
          // kb-service binds its port first and builds the index afterwards, so
          // the MCP endpoint lists tools while /health still reports "starting"
          // (HTTP 200). Attach at that point: the host sees the tools within
          // seconds, and tool calls wait for the index inside the service. A
          // failed build is "degraded" (HTTP 503) and is rejected above. Older
          // images only bind after the build, so they never report "starting".
          const mcpRunning = health.mcp === "running";
          if (health.status === "ok" && health.service === "ready") return resolve();
          if (health.status === "starting" && mcpRunning) return resolve();
          reject(new Error(`service status ${health.status || "unknown"}`));
        } catch {
          reject(new Error("invalid health response"));
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy();
      reject(new Error("timeout"));
    });
  });
}

async function waitFor(checkFn, timeoutMs = READY_TIMEOUT_MS, intervalMs = POLL_INTERVAL_MS) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      await checkFn();
      return true;
    } catch {
      // Retry until the timeout expires.
    }
    await wait(intervalMs);
  }
  return false;
}

async function isEndpointReady(port) {
  const { healthUrl, mcpUrl } = makeUrls(port);

  try {
    await getReadyHealth(healthUrl);
    await getHttpStatus(mcpUrl, {
      acceptStatus: (statusCode) => statusCode !== 404,
      headers: { Accept: "application/json, text/event-stream" },
    });
    return true;
  } catch {
    return false;
  }
}

async function waitForEndpointReady(port, timeoutMs = 8000) {
  return waitFor(async () => {
    if (!(await isEndpointReady(port))) {
      throw new Error("endpoint not ready");
    }
  }, timeoutMs);
}

async function getContainerState(container) {
  try {
    const output = await runCapture("docker", ["inspect", container], { echoStderr: false });
    const [details] = JSON.parse(output);
    const binding = details?.NetworkSettings?.Ports?.["1111/tcp"]?.[0];
    const wikiMount = details?.Mounts?.find((mount) => mount.Destination === KB_WIKI_ROOT);
    return {
      running: Boolean(details?.State?.Running),
      port: binding?.HostPort || null,
      hostIp: binding?.HostIp || null,
      wikiSource: wikiMount?.Source || null,
    };
  } catch (error) {
    if (isMissingContainerError(error)) {
      return { running: false, port: null, hostIp: null, wikiSource: null };
    }
    throw error;
  }
}

function normalizeMountPath(value) {
  // Docker Desktop reports Windows bind sources in its Linux VM form,
  // e.g. /run/desktop/mnt/host/c/repo, for the same directory as C:\repo.
  const desktop = String(value).replace(/\\/g, "/").match(/^\/run\/desktop\/mnt\/host\/([a-zA-Z])(\/.*)?$/);
  if (desktop) {
    return `${desktop[1].toLowerCase()}:${(desktop[2] || "").replace(/\/+$/, "")}`.toLowerCase();
  }
  const normalized = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

// A container keeps its original bind mounts. If the repository was moved or
// re-created, a healthy container can still serve the old (now missing) path.
function wikiMountMatches(wikiSource, wikiPath) {
  return !wikiSource || normalizeMountPath(wikiSource) === normalizeMountPath(wikiPath);
}

function parseTimeoutMs(raw, fallback, name, { allowZero = false } = {}) {
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`Invalid ${name} "${raw}". Expected a ${allowZero ? "non-negative" : "positive"} integer.`);
  }
  return value;
}

async function attachToRunningContainer(name) {
  const existingContainer = await getContainerState(name);
  if (!existingContainer.running || !existingContainer.port) {
    return null;
  }
  if (existingContainer.hostIp !== KB_BIND_ADDRESS) {
    return null;
  }
  const wikiPath = path.join(ROOT, "wiki");
  if (!wikiMountMatches(existingContainer.wikiSource, wikiPath)) {
    // Returning null makes the caller replace the container with the current mounts.
    console.error(
      `KB container "${name}" mounts ${existingContainer.wikiSource} instead of ${wikiPath}; recreating it.`
    );
    return null;
  }

  const port = Number(existingContainer.port);
  if (!(await waitForEndpointReady(port, HEALTH_TIMEOUT_MS))) {
    throw new Error(
      `Existing KB container "${name}" is running on port ${port} but is not responding`
    );
  }

  return port;
}

function runCapture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { echoStderr = true, ...spawnOptions } = options;
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...spawnOptions,
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (echoStderr) process.stderr.write(chunk);
    });

    child.on("exit", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited with ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
    });

    child.on("error", reject);
  });
}

function isMissingContainerError(error) {
  return /no such (?:object|container)/i.test(String(error?.message || error));
}

async function ensureDockerDaemon() {
  let lastError;
  const deadline = Date.now() + DOCKER_DAEMON_TIMEOUT_MS;
  do {
    try {
      await runCapture("docker", ["info", "--format", "{{.ServerVersion}}"], {
        echoStderr: false,
      });
      return;
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new Error("Docker CLI was not found. Install Docker Desktop (or Docker Engine) and ensure docker is on PATH.", { cause: error });
      }
      if (!isDockerDaemonUnavailable(error)) throw error;
      lastError = error;
    }
    if (Date.now() >= deadline) break;
    await wait(POLL_INTERVAL_MS);
  } while (Date.now() < deadline);

  throw new Error(dockerUnavailableMessage(lastError), { cause: lastError });
}

async function removeContainer() {
  if (!containerName) return;
  try {
    await runCapture("docker", ["rm", "-f", containerName], {
      echoStderr: false,
    });
  } catch (error) {
    if (!isMissingContainerError(error)) throw error;
  }
}

// Pull the pinned image explicitly when it is not present locally, so progress
// goes to stderr and a failure names the image instead of surfacing as a
// generic `docker run` error.
async function ensureImage() {
  try {
    await runCapture("docker", ["image", "inspect", IMAGE], { echoStderr: false });
    return;
  } catch (error) {
    if (error?.code === "ENOENT") throw error;
  }
  process.stderr.write(`Pulling ${IMAGE} (first start only)...\n`);
  try {
    await run("docker", ["pull", IMAGE]);
  } catch (error) {
    throw new Error(
      `Could not pull the wiki image ${IMAGE}. Check network access and that this version is published, or set KB_IMAGE to a local image. ${error.message}`,
      { cause: error }
    );
  }
}

async function startContainer(port) {
  const wikiPath = path.join(ROOT, "wiki");
  // The wiki is bind-mounted into the container; create it so Docker does not
  // create a root-owned directory on first start.
  fs.mkdirSync(wikiPath, { recursive: true });
  const rerankerEnabled = ["1", "true", "yes", "on"].includes(
    KB_RERANKER.trim().toLowerCase()
  );
  // When reranking is enabled with a host model directory, mount it read-only so
  // the container can load the cross-encoder without baking it into the image.
  const CONTAINER_RERANKER_PATH = "/opt/reranker";
  const mountReranker = rerankerEnabled && KB_RERANKER_MODEL_PATH.trim() !== "";
  const rerankerModelPathForContainer = mountReranker
    ? CONTAINER_RERANKER_PATH
    : KB_RERANKER_MODEL_PATH;
  if (KB_RESTART_POLICY && !/^(no|always|unless-stopped|on-failure(:\d+)?)$/.test(KB_RESTART_POLICY)) {
    throw new Error(
      `Invalid KB_RESTART_POLICY "${KB_RESTART_POLICY}". Expected no, always, unless-stopped, or on-failure[:max].`
    );
  }
  const dockerArgs = [
    "run",
    "-d",
    "--name",
    containerName,
    ...(KB_RESTART_POLICY ? ["--restart", KB_RESTART_POLICY] : []),
    // Defense in depth; service-level dumpability protection also covers piped cores.
    "--ulimit",
    "core=0:0",
    "-p",
    dockerPublishArgument(port),
    "-e",
    `KB_WIKI_ROOT=${KB_WIKI_ROOT}`,
    "-e",
    `KB_REPOSITORY_ROOT=${KB_REPOSITORY_ROOT}`,
    "-e",
    `KB_ROOT=${KB_ROOT}`,
    "-e",
    `KB_EMBEDDING_MODEL=${KB_EMBEDDING_MODEL}`,
    "-e",
    `KB_CHUNK_TOKENS=${KB_CHUNK_TOKENS}`,
    "-e",
    `KB_TOP_K=${KB_TOP_K}`,
    "-e",
    `KB_MIN_RELEVANCE=${KB_MIN_RELEVANCE}`,
    "-e",
    `KB_EVIDENCE_MAX_ANCHORS=${KB_EVIDENCE_MAX_ANCHORS}`,
    "-e",
    `KB_MERGE_ADJACENT_WINDOW=${KB_MERGE_ADJACENT_WINDOW}`,
    "-e",
    `KB_WATCH_INTERVAL_SECONDS=${KB_WATCH_INTERVAL_SECONDS}`,
    "-e",
    `KB_HYBRID_SEARCH=${KB_HYBRID_SEARCH}`,
    "-e",
    `KB_LEXICAL_CANDIDATES=${KB_LEXICAL_CANDIDATES}`,
    "-e",
    `KB_RRF_K=${KB_RRF_K}`,
    "-e",
    `KB_DENSE_WEIGHT=${KB_DENSE_WEIGHT}`,
    "-e",
    `KB_LEXICAL_WEIGHT=${KB_LEXICAL_WEIGHT}`,
    "-e",
    `KB_LEXICAL_MIN_SCORE=${KB_LEXICAL_MIN_SCORE}`,
    "-e",
    `KB_EVIDENCE_CHANGED_PENALTY=${KB_EVIDENCE_CHANGED_PENALTY}`,
    "-e",
    `KB_RERANKER=${KB_RERANKER}`,
    "-e",
    `KB_RERANKER_MODEL_PATH=${rerankerModelPathForContainer}`,
    "-e",
    `KB_RERANKER_TOP_N=${KB_RERANKER_TOP_N}`,
    ...OPTIONAL_SERVICE_ENV.flatMap((name) =>
      process.env[name] ? ["-e", `${name}=${process.env[name]}`] : []
    ),
    "-v",
    `${wikiPath}:${KB_WIKI_ROOT}`,
    "-v",
    `${ROOT}:${KB_REPOSITORY_ROOT}:ro`,
    "-v",
    `${kbVolume}:${KB_ROOT}`,
    "-v",
    `${modelCacheVolume}:${MODEL_CACHE_ROOT}`,
  ];
  if (mountReranker) {
    dockerArgs.push(
      "-v",
      `${path.resolve(KB_RERANKER_MODEL_PATH)}:${CONTAINER_RERANKER_PATH}:ro`
    );
  }
  dockerArgs.push(IMAGE);
  await ensureImage();
  await run("docker", dockerArgs);
}

function isDockerDaemonUnavailable(error) {
  const message = String(error?.message || error).toLowerCase();
  return [
    "failed to connect to the docker api",
    "dockerdesktoplinuxengine",
    "docker daemon is not running",
    "cannot connect to the docker daemon",
    "is the docker daemon running",
  ].some(fragment => message.includes(fragment));
}

function dockerUnavailableMessage(error) {
  return [
    "Docker Desktop's Linux engine is unavailable.",
    "Start Docker Desktop (or wait for it to finish starting), then keep this agent session open; wiki-manager will retry automatically.",
    `Docker detail: ${error.message}`,
  ].join(" ");
}

async function startOrAttachContainer(port) {
  try {
    await startContainer(port);
  } catch (startError) {
    if (isDockerDaemonUnavailable(startError)) {
      throw new Error(dockerUnavailableMessage(startError), { cause: startError });
    }
    const attachedPort = await attachToRunningContainer(containerName);
    if (attachedPort !== null) {
      return makeUrls(attachedPort).mcpUrl;
    }

    // A stopped or unhealthy container is stale. Removing it is safe because
    // attachToRunningContainer has already established that it is not serving.
    await removeContainer();
    try {
      await startContainer(port);
    } catch (retryError) {
      // Another runner may have won the create race after stale cleanup.
      const raceWinnerPort = await attachToRunningContainer(containerName);
      if (raceWinnerPort !== null) {
        return makeUrls(raceWinnerPort).mcpUrl;
      }
      if (isDockerDaemonUnavailable(retryError)) {
        throw new Error(dockerUnavailableMessage(retryError), { cause: retryError });
      }
      throw new Error(
        `Unable to start or attach to KB container "${containerName}": ${retryError.message}`,
        { cause: startError }
      );
    }
  }

  const { healthUrl, mcpUrl } = makeUrls(port);
  const ready = await waitFor(() => getReadyHealth(healthUrl), HEALTH_TIMEOUT_MS, 1000);
  if (!ready) {
    throw new Error(
      `KB container "${containerName}" did not become healthy within ${HEALTH_TIMEOUT_MS}ms`
    );
  }
  return mcpUrl;
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exit(0);
}

function writeFramedJson(jsonText) {
  const payload = Buffer.from(jsonText, "utf8");
  const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "utf8");
  process.stdout.write(Buffer.concat([header, payload]));
}

function writeNdjson(jsonText) {
  process.stdout.write(`${jsonText}\n`);
}

function parseSseMessages(body) {
  const messages = [];
  const lines = body.split(/\r?\n/);
  const dataLines = [];

  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
      continue;
    }
    if (line.trim() === "" && dataLines.length > 0) {
      messages.push(dataLines.join("\n"));
      dataLines.length = 0;
    }
  }
  if (dataLines.length > 0) {
    messages.push(dataLines.join("\n"));
  }
  return messages.filter((m) => m && m !== "[DONE]");
}

function postMcpJson(mcpUrl, jsonText, sessionId, { timeoutMs = 30000, protocolVersion } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(mcpUrl);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Content-Length": Buffer.byteLength(jsonText, "utf8"),
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;
    let settled = false;
    let deadline;
    function finish(error, response) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve(response);
    }

    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: "POST",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", (error) => finish(error));
        res.on("aborted", () => finish(new Error("MCP HTTP response aborted")));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          finish(null, {
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body,
          });
        });
      }
    );

    req.on("error", (error) => finish(error));
    // A socket inactivity timeout resets on SSE keepalives. Use a wall-clock
    // deadline so one unfinished response cannot wedge the entire stdio queue.
    deadline = setTimeout(() => {
      const error = new Error("MCP HTTP request timeout");
      finish(error);
      req.destroy(error);
    }, timeoutMs);
    req.write(jsonText, "utf8");
    req.end();
  });
}

// Stateful HTTP sessions can expire independently of the stdio client. Keep
// renewal private to the bridge; never replay a possibly executed mutation after
// a network error or timeout. Only HTTP 404 guarantees session rejection.
function createMcpMessageHandler(mcpUrl, writeJson, options = {}) {
  let sessionId = null;
  let protocolVersion;
  let initializeRequest;
  let needsSessionRenewal = false;

  function messages(response) {
    const contentType = String(response.headers["content-type"] || "");
    const bodies = contentType.includes("text/event-stream")
      ? parseSseMessages(response.body)
      : response.body.trim() ? [response.body] : [];
    return bodies.map(body => JSON.parse(body));
  }

  async function send(request, session = sessionId) {
    return postMcpJson(mcpUrl, JSON.stringify(request), session, { ...options, protocolVersion });
  }

  function checkResponse(response, request) {
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`MCP HTTP ${response.statusCode}`);
    }
    const parsed = messages(response);
    if (Object.hasOwn(request, "id")) {
      const reply = parsed.find(message => message.id === request.id &&
        (Object.hasOwn(message, "result") || Object.hasOwn(message, "error")));
      if (!reply) throw new Error("MCP HTTP response did not contain the matching request ID");
      return { parsed, reply };
    }
    return { parsed };
  }

  function rememberSession(response, reply) {
    const nextSession = response.headers["mcp-session-id"];
    sessionId = typeof nextSession === "string" && nextSession ? nextSession : null;
    protocolVersion = reply.result?.protocolVersion;
  }

  async function renewSession() {
    sessionId = null;
    if (!initializeRequest) throw new Error("MCP session expired before successful initialization");
    const response = await send(initializeRequest, null);
    const { reply } = checkResponse(response, initializeRequest);
    if (reply.error) throw new Error("MCP session reinitialization failed");
    rememberSession(response, reply);
    checkResponse(await send({ jsonrpc: "2.0", method: "notifications/initialized" }), {});
    needsSessionRenewal = false;
  }

  return async function handleMessage(jsonText) {
    let request;
    try {
      request = JSON.parse(jsonText);
      if (!request || Array.isArray(request) || typeof request !== "object") {
        throw new Error("Expected one MCP JSON-RPC message");
      }
      const initializing = request.method === "initialize";
      if (initializing) {
        sessionId = null;
        protocolVersion = undefined;
        initializeRequest = undefined;
        needsSessionRenewal = false;
      }
      // A failed renewal must remain recoverable on the next call, rather than
      // sending sessionless requests forever after a transient initialize error.
      if (needsSessionRenewal && !initializing) {
        await renewSession();
        if (request.method === "notifications/initialized") return;
      }
      let response = await send(request);
      if (response.statusCode === 404 && sessionId && !initializing) {
        needsSessionRenewal = true;
        await renewSession();
        // Renewal already delivered this notification to the new session.
        if (request.method === "notifications/initialized") return;
        response = await send(request);
      }
      if (response.statusCode === 404 && sessionId && !initializing) needsSessionRenewal = true;
      const { parsed, reply } = checkResponse(response, request);
      if (initializing && reply?.result) {
        initializeRequest = request;
        rememberSession(response, reply);
      }
      // HTTP errors often use id:null or id:"server-error". Never pass those
      // through as replies: the stdio client's pending request would time out.
      if (Object.hasOwn(request, "id")) {
        for (const message of parsed) {
          if (typeof message.method === "string" || !Object.hasOwn(message, "id") || message === reply) {
            writeJson(JSON.stringify(message));
          }
        }
      }
    } catch (error) {
      if (request && Object.hasOwn(request, "id")) {
        writeJson(JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32000, message: error.message || String(error) },
        }));
      } else {
        console.error(`wiki-manager: ${error.message || String(error)}`);
      }
    }
  };
}

// Reads newline-delimited or Content-Length framed JSON-RPC from stdin and hands
// each message to `handle`. With `serialize` (the eager bridge) messages run one
// at a time; otherwise the handler owns its own ordering.
function startStdioBridge(createHandler, { serialize = true } = {}) {
  if (bridgeStarted) return;
  bridgeStarted = true;

  let buffer = Buffer.alloc(0);
  let pendingLength = null;
  let queue = Promise.resolve();
  const decoder = new StringDecoder("utf8");
  let inputMode = null; // "framed" | "ndjson"
  const handler = createHandler((jsonText) => {
    const writeJson = inputMode === "ndjson" ? writeNdjson : writeFramedJson;
    writeJson(jsonText);
  });
  const handleMessage = typeof handler === "function" ? handler : handler.handle;

  function dispatch(jsonText) {
    if (serialize) {
      queue = queue
        .then(() => handleMessage(jsonText))
        .catch((err) => {
          console.error(err);
          process.exit(1);
        });
    } else {
      Promise.resolve(handleMessage(jsonText)).catch((err) => {
        console.error(err?.message || String(err));
      });
    }
  }

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (true) {
      if (inputMode === null) {
        const snapshot = buffer.toString("utf8");
        const trimmed = snapshot.trimStart();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
          // Some clients send plain JSON messages without explicit framing.
          // Treat as line-delimited mode and fall back to whole-buffer JSON parsing below.
          inputMode = "ndjson";
        } else if (/content-length\s*:/i.test(snapshot)) {
          inputMode = "framed";
        } else {
          break;
        }
      }

      if (inputMode === "ndjson") {
        const lf = buffer.indexOf("\n");
        if (lf === -1) {
          const maybeJson = buffer.toString("utf8").trim();
          if (maybeJson.length === 0) break;
          try {
            JSON.parse(maybeJson);
            buffer = Buffer.alloc(0);
            dispatch(maybeJson);
            continue;
          } catch {
            break;
          }
        }

        const line = buffer.slice(0, lf).toString("utf8").trim();
        buffer = buffer.slice(lf + 1);
        if (line.length === 0) continue;

        dispatch(line);
        continue;
      }

      if (pendingLength === null) {
        let markerIndex = buffer.indexOf("\r\n\r\n");
        let markerLength = 4;
        if (markerIndex === -1) {
          markerIndex = buffer.indexOf("\n\n");
          markerLength = 2;
        }
        if (markerIndex === -1) break;

        const headerText = buffer.slice(0, markerIndex).toString("utf8");
        const match = headerText.match(/content-length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.slice(markerIndex + markerLength);
          continue;
        }
        pendingLength = Number(match[1]);
        buffer = buffer.slice(markerIndex + markerLength);
      }

      if (buffer.length < pendingLength) break;

      const payload = buffer.slice(0, pendingLength);
      buffer = buffer.slice(pendingLength);
      pendingLength = null;
      dispatch(decoder.write(payload));
    }
  });

  process.stdin.on("end", () => {
    const drained = typeof handler.idle === "function" ? handler.idle() : queue;
    Promise.resolve(drained).finally(() => shutdown().catch(() => process.exit(1)));
  });
}

function startHttpBridge(mcpUrl) {
  startStdioBridge((writeJson) => createMcpMessageHandler(mcpUrl, writeJson));
}

// Plain GET of the service's /changes with a wall-clock deadline; rejects on a
// non-2xx status or a body that is not JSON.
function getChangesJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", (error) => {
        clearTimeout(deadline);
        reject(error);
      });
      res.on("end", () => {
        clearTimeout(deadline);
        if (res.statusCode < 200 || res.statusCode > 299) {
          reject(new Error(`/changes returned HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(error);
        }
      });
    });
    const deadline = setTimeout(() => {
      const error = new Error("/changes request timeout");
      reject(error);
      req.destroy(error);
    }, CHANGE_FETCH_TIMEOUT_MS);
    req.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
  });
}

// Polls the service's change log and turns new events into resource notices.
// The next poll is scheduled only after the previous one finishes, so polls never
// overlap. Failures are silent: the cursor stays put and the next poll retries.
function createChangePoller({
  changesUrl,
  intervalMs,
  subscriptions,
  clientReady,
  writeJson,
  fetchJson = getChangesJson,
}) {
  let epoch = null;
  let seq = 0;
  let timer = null;
  let stopped = false;
  let started = false;

  const notify = (method, params) =>
    writeJson(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }));

  async function pollOnce() {
    const url = new URL(changesUrl);
    url.searchParams.set("since", String(seq));
    if (epoch !== null) url.searchParams.set("epoch", epoch);
    let data;
    try {
      data = await fetchJson(url);
    } catch {
      return;
    }
    if (!data || typeof data.epoch !== "string" || !Number.isInteger(data.seq)) return;
    const firstPoll = epoch === null;
    epoch = data.epoch;
    seq = data.seq;
    if (firstPoll || stopped || !clientReady()) return;

    const events = Array.isArray(data.events)
      ? data.events.filter((event) => event && typeof event === "object")
      : [];
    if (data.reset || events.some((event) => event.kind === "created" || event.kind === "deleted")) {
      notify("notifications/resources/list_changed");
    }
    const updated = new Set();
    if (data.reset) {
      for (const uri of subscriptions) updated.add(uri);
    } else if (events.length > 0) {
      for (const event of events) {
        if (subscriptions.has(event.uri)) updated.add(event.uri);
      }
      for (const uri of ["wiki://tree", "wiki://schema", "wiki://graph", "wiki://verification"]) {
        if (subscriptions.has(uri)) updated.add(uri);
      }
    }
    for (const uri of updated) notify("notifications/resources/updated", { uri });
  }

  async function loop() {
    try {
      await pollOnce();
    } catch {
      // A malformed response must not end the chain; the next poll retries.
    }
    if (stopped) return;
    timer = setTimeout(loop, intervalMs);
    timer.unref();
  }

  return {
    pollOnce,
    start() {
      if (started || stopped) return;
      started = true;
      loop();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = null;
    },
  };
}

function recoveryCommands() {
  return (
    "Recovery: in the repository root run `npx -y @ihorleleka/wiki-kit start .` " +
    "(or `doctor . --live` to diagnose), then retry. " +
    "A client that listed no wiki_* tools needs a new session (or /mcp reconnect) to get them."
  );
}

// Answers initialize, ping, tools/list and resources/templates/list from the static manifest right away,
// starts the container in the background and holds tool calls until it is ready.
// A call that is still waiting after `warmupTimeoutMs` gets a "warming up" error
// instead of a host-level timeout; the next call retries a failed warm-up.
function createWarmingHandler(warmUp, writeJson, options = {}) {
  const warmupTimeoutMs = options.warmupTimeoutMs ?? WARMUP_TIMEOUT_MS;
  const bridgeOptions = options.bridgeOptions || {};
  let phase = "idle"; // idle | starting | ready | failed
  let warmPromise = null;
  let lastError = null;
  let backend = null; // real handler once the service is attached
  let suppressBackendOutput = false;
  let clientInitialize = null;
  let clientInitialized = false;
  let backendQueue = Promise.resolve();
  let forwardedInitialize = null; // { id } while a forwarded re-initialize awaits its reply
  const subscriptions = new Set();
  const changePollMs = options.changePollMs ?? CHANGE_POLL_MS;
  let changePoller = null;

  const reply = (id, result) => writeJson(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const fail = (id, code, message) =>
    writeJson(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));

  // One poller per bridge: it turns the service's change log into resource
  // notices. A retried warm-up keeps the poller it already has.
  function startChangePoller(mcpUrl) {
    if (changePoller || changePollMs <= 0) return;
    changePoller = createChangePoller({
      changesUrl: new URL("/changes", mcpUrl),
      intervalMs: changePollMs,
      subscriptions,
      clientReady: () => clientInitialized,
      writeJson,
    });
    changePoller.start();
  }

  function begin() {
    if (phase === "starting" || phase === "ready") return warmPromise;
    phase = "starting";
    lastError = null;
    warmPromise = Promise.resolve()
      .then(warmUp)
      .then(async (mcpUrl) => {
        const replayed = [];
        backend = createMcpMessageHandler(
          mcpUrl,
          (text) => {
            if (suppressBackendOutput) replayed.push(text);
            else writeJson(withBridgeCapabilities(text));
          },
          bridgeOptions
        );
        // The client already completed its handshake with the static manifest;
        // replay it so the real HTTP session exists, without a second reply.
        if (clientInitialize) {
          suppressBackendOutput = true;
          try {
            await backend(JSON.stringify(clientInitialize));
            const failure = replayed.map((text) => JSON.parse(text)).find((message) => message.error);
            if (failure) throw new Error(`service rejected initialize: ${failure.error.message}`);
            if (clientInitialized) {
              await backend(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
            }
          } finally {
            suppressBackendOutput = false;
          }
        }
        phase = "ready";
        startChangePoller(mcpUrl);
      })
      .catch((error) => {
        phase = "failed";
        lastError = error;
        backend = null;
        console.error(`wiki-manager warm-up failed: ${error?.message || String(error)}`);
        throw error;
      });
    warmPromise.catch(() => {});
    return warmPromise;
  }

  // The service does not know the bridge sends resource notices; the forwarded
  // initialize reply (matched by id) must still advertise them.
  function withBridgeCapabilities(text) {
    if (!forwardedInitialize) return text;
    try {
      const message = JSON.parse(text);
      if (message?.id !== forwardedInitialize.id || !message.result) return text;
      forwardedInitialize = null;
      message.result.capabilities = {
        ...message.result.capabilities,
        resources: { ...message.result.capabilities?.resources, ...manifest.RESOURCE_CAPABILITIES },
      };
      return JSON.stringify(message);
    } catch {
      return text;
    }
  }

  function warmingMessage(timedOut) {
    if (phase === "failed") {
      return `wiki-manager could not start: ${lastError?.message || "unknown error"}. ${recoveryCommands()}`;
    }
    return (
      "wiki-manager is warming up: the knowledge-service container is still starting " +
      `(${timedOut ? `waited ${Math.round(warmupTimeoutMs / 1000)}s` : "not ready"}). ` +
      "Retry this call in 30-60 seconds; do not fall back to local-file mode silently. " +
      recoveryCommands()
    );
  }

  async function waitUntilReady(deadlineAt) {
    if (phase === "failed") begin(); // retry once per call after a failure
    const remaining = Math.max(0, deadlineAt - Date.now());
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), remaining); });
    try {
      const outcome = await Promise.race([begin().then(() => "ready", () => "failed"), timeout]);
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  function negotiate(requested) {
    return manifest.SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : manifest.SUPPORTED_PROTOCOL_VERSIONS[0];
  }

  function forward(request, jsonText) {
    const arrival = Date.now();
    const run = async () => {
      const outcome = backend && phase === "ready"
        ? "ready"
        : await waitUntilReady(arrival + warmupTimeoutMs);
      if (outcome !== "ready") {
        if (!Object.hasOwn(request, "id")) return;
        const text = warmingMessage(outcome === "timeout");
        if (request.method === "tools/call") {
          reply(request.id, { content: [{ type: "text", text }], isError: true });
        } else {
          fail(request.id, -32000, text);
        }
        return;
      }
      await backend(jsonText);
    };
    backendQueue = backendQueue.then(run).catch((error) => {
      console.error(`wiki-manager: ${error?.message || String(error)}`);
    });
    return backendQueue;
  }

  async function handle(jsonText) {
    let request;
    try {
      request = JSON.parse(jsonText);
    } catch {
      return;
    }
    if (!request || Array.isArray(request) || typeof request !== "object") return;
    const hasId = Object.hasOwn(request, "id");

    // The bridge speaks the initialize handshake (it replays it to the service
    // after warm-up). An error to the 2026-07 server/discover probe makes modern
    // clients fall back to that handshake at once instead of waiting for Docker.
    if (request.method === "server/discover" && hasId) {
      fail(request.id, -32601, "Method not found: use the initialize handshake");
      return;
    }
    if (request.method === "initialize") {
      clientInitialize = request;
      clientInitialized = false;
      subscriptions.clear();
      // A new handshake discards any earlier backend session state.
      if (backend && phase === "ready") {
        forwardedInitialize = { id: request.id };
        await forward(request, jsonText);
        forwardedInitialize = null;
      } else {
        begin();
        reply(request.id, {
          protocolVersion: negotiate(request.params?.protocolVersion),
          capabilities: { tools: { listChanged: false }, resources: manifest.RESOURCE_CAPABILITIES },
          serverInfo: manifest.SERVER_INFO,
          instructions: manifest.INSTRUCTIONS,
        });
      }
      return;
    }
    if (request.method === "notifications/initialized") {
      clientInitialized = true;
      if (backend && phase === "ready") await forward(request, jsonText);
      return;
    }
    // Subscriptions live in the bridge (it sends the notices), never in the service.
    if ((request.method === "resources/subscribe" || request.method === "resources/unsubscribe") && hasId) {
      const uri = request.params?.uri;
      if (typeof uri !== "string" || !uri) {
        fail(request.id, -32602, "Invalid params: uri is required");
        return;
      }
      if (request.method === "resources/subscribe") subscriptions.add(uri);
      else subscriptions.delete(uri);
      reply(request.id, {});
      return;
    }
    if (request.method === "ping" && hasId) {
      reply(request.id, {});
      return;
    }
    if (request.method === "tools/list" && hasId && !(backend && phase === "ready")) {
      reply(request.id, { tools: manifest.TOOLS });
      return;
    }
    // Templates are static; resources/list names every note, so it waits for the service.
    if (request.method === "resources/templates/list" && hasId && !(backend && phase === "ready")) {
      reply(request.id, { resourceTemplates: manifest.RESOURCE_TEMPLATES });
      return;
    }
    // Notifications and client replies have nothing to go to before the service
    // is attached; real requests wait for it (bounded by the warm-up deadline).
    if (!hasId && !(backend && phase === "ready")) return;
    if (hasId && typeof request.method !== "string" && !(backend && phase === "ready")) return;
    forward(request, jsonText);
  }

  return {
    handle,
    // Called when stdin ends: no more notices, then drain queued requests.
    idle: () => {
      changePoller?.stop();
      return backendQueue;
    },
    begin,
    getPhase: () => phase,
    subscriptions,
    clientReady: () => clientInitialized,
  };
}

async function warmUpService() {
  const resourceNames = deriveResourceNames(ROOT);
  kbVolume = resourceNames.kbVolume;
  modelCacheVolume = resourceNames.hfCacheVolume;
  containerName = resourceNames.containerName;

  await ensureDockerDaemon();
  const attachedPort = await attachToRunningContainer(containerName);
  if (attachedPort !== null) return makeUrls(attachedPort).mcpUrl;
  const selectedPort = await selectPort();
  return startOrAttachContainer(selectedPort);
}

async function main() {
  process.on("SIGINT", () => {
    shutdown().catch(() => process.exit(1));
  });
  process.on("SIGTERM", () => {
    shutdown().catch(() => process.exit(1));
  });

  validateBindAddress();

  const lifecycleCommand = (process.env.KB_LIFECYCLE_COMMAND || "").trim().toLowerCase();
  if (lifecycleCommand && !["start", "stop", "restart"].includes(lifecycleCommand)) {
    throw new Error(`Unknown KB_LIFECYCLE_COMMAND: ${lifecycleCommand}`);
  }

  // Normal MCP launch: answer the host immediately, warm the container up in
  // the background. Lifecycle commands and attach-only diagnostics stay blocking
  // so their exit code reports the outcome.
  if (!lifecycleCommand && process.env.KB_ATTACH_ONLY !== "1" && LAZY_INIT) {
    startStdioBridge(
      (writeJson) => {
        const handler = createWarmingHandler(warmUpService, writeJson);
        handler.begin();
        return handler;
      },
      { serialize: false }
    );
    return;
  }

  const resourceNames = deriveResourceNames(ROOT);
  kbVolume = resourceNames.kbVolume;
  modelCacheVolume = resourceNames.hfCacheVolume;
  containerName = resourceNames.containerName;

  await ensureDockerDaemon();

  if (lifecycleCommand === "stop") {
    await removeContainer();
    return;
  }
  if (lifecycleCommand === "restart") {
    await removeContainer();
  }

  const attachedPort = await attachToRunningContainer(containerName);
  if (attachedPort !== null) {
    if (lifecycleCommand) return;
    startHttpBridge(makeUrls(attachedPort).mcpUrl);
    return;
  }

  if (process.env.KB_ATTACH_ONLY === "1") {
    throw new Error(
      `KB container "${containerName}" is not already running and healthy; attach-only diagnostics will not start or replace it`
    );
  }

  const selectedPort = await selectPort();
  const mcpUrl = await startOrAttachContainer(selectedPort);
  if (lifecycleCommand) return;
  startHttpBridge(mcpUrl);
}

if (require.main === module) {
  main().catch(async (err) => {
    // This process is normally launched by an MCP host.  Serializing the
    // Error object here includes a JavaScript stack which the host surfaces as
    // a startup failure, even for an expected Docker Desktop startup race.
    // Keep stderr actionable while preserving the non-zero exit code the host
    // uses to trigger its reconnect policy.
    console.error(err?.message || String(err));
    process.exit(1);
  });
}

module.exports = {
  warmUpService,
  wikiMountMatches,
  canonicalRepositoryRoot,
  deriveResourceNames,
  createMcpMessageHandler,
  createWarmingHandler,
  createChangePoller,
  postMcpJson,
};
