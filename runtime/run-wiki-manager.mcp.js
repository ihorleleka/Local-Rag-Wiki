#!/usr/bin/env node

const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const http = require("http");
const net = require("net");
const { StringDecoder } = require("string_decoder");
const {
  COMPATIBILITY,
  DEFAULT_IMAGE,
  canonicalRepositoryRoot,
  deriveResourceNames,
  resolveDockerCommand,
} = require("./wiki-manager-contract");
const manifest = require("./wiki-manager-manifest");
const {
  availableUpdate,
  isUpdateCheckEnabled,
  refreshRelease,
  repositoryKey,
  updateNotice,
} = require("./update-check");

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
const KB_BIND_ADDRESS = normalizeAddress((process.env.KB_BIND_ADDRESS || DEFAULT_BIND_ADDRESS).trim());
// Explicit opt-in required to bind a non-loopback address (network exposure).
const ALLOW_NETWORK_EXPOSURE = ["1", "true"].includes(
  (process.env.KB_ALLOW_NETWORK_EXPOSURE || "").trim().toLowerCase()
);
const KB_WIKI_ROOT = "/workspace/wiki";
const KB_REPOSITORY_ROOT = "/repository";
const KB_ROOT = "/workspace/.kb";
// Where the shared git directory of a worktree or submodule is mounted.
const KB_GIT_ROOT = "/repository-git";
// Service settings passed to the container only when the user sets them, so
// the service keeps its own defaults otherwise.
const OPTIONAL_SERVICE_ENV = [
  "KB_STALENESS_DAYS",
  "KB_STALENESS_KINDS",
  "KB_PENDING_MAX_DAYS",
  "KB_NOTE_MAX_LINES",
  "KB_RESOURCE_PAGE_SIZE",
  "KB_ALLOWED_HOSTS",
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
// Invalid settings found while this module loads; main() reports them.
const configurationErrors = [];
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
// Longest wait for a docker command that only asks or removes something.
const DOCKER_PROBE_TIMEOUT_MS = 30000;
const DOCKER_REMOVE_TIMEOUT_MS = 60000;
// How long a container may stay "created" before it counts as abandoned. Another
// runner that just created it is normally starting it.
const CREATED_GRACE_MS = 10000;
// A container that stopped moments ago may be in the middle of a restart.
const EXITED_GRACE_MS = 2000;
// While Docker restarts a crashed container it reports it as running, without a port.
const NO_PORT_GRACE_MS = 10000;
// How often a wait for health checks that the container is still the same one.
const RECHECK_INTERVAL_MS = 3000;
const MAX_PORT_ATTEMPTS = 5;
// Marks the containers this process created, to recognise one that failed to start.
const START_LABEL = "io.github.ihorleleka.project-rag-wiki.started-by";
const START_TOKEN = crypto.randomUUID();
// Commands we recommend name this version: an unpinned one could start a newer
// image than the repository has pinned.
const WIKI_KIT_COMMAND = `npx -y @ihorleleka/wiki-kit@${COMPATIBILITY.wikiKitVersion}`;
// How often the bridge asks the service for note changes to turn into resource
// notices (ms). 0 disables the poller.
const CHANGE_POLL_MS = parseTimeoutMs(
  process.env.KB_CHANGE_POLL_MS,
  3000,
  "KB_CHANGE_POLL_MS",
  { allowZero: true }
);
const CHANGE_FETCH_TIMEOUT_MS = 5000;

// How long an attached service may take to answer one request.
const SERVICE_TIMEOUT_MS = 30000;
// How long a cancelled request may still occupy the queue.
const CANCEL_GRACE_MS = 2000;

let shuttingDown = false;
let bridgeStarted = false;
let containerName = null;

// Runs docker and resolves with its stdout. `echo` streams the output to stderr
// (stdout belongs to the MCP protocol); `timeoutMs` 0 means no limit.
function runDocker(args, { echo = false, timeoutMs = DOCKER_PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveDockerCommand({ repositoryRoot: ROOT }), args, {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          child.kill("SIGKILL");
          reject(Object.assign(
            new Error(`docker ${args[0]} did not answer within ${timeoutMs}ms`),
            { code: "ETIMEDOUT" }
          ));
        }, timeoutMs)
      : null;

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (echo) process.stderr.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (echo) process.stderr.write(chunk);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`docker exited with ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// An IPv6 address has many spellings; Docker reports the shortest one.
function normalizeAddress(address) {
  return net.isIPv6(address) && !address.includes("%")
    ? new URL(`http://[${address}]`).hostname.slice(1, -1)
    : address;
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

// The service refuses Host names it does not know. The runner may connect through
// another bind address, but it always runs on this machine, so it says so.
function loopbackHostHeader(url) {
  return { Host: `${DEFAULT_BIND_ADDRESS}:${new URL(url).port}` };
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
  if (!process.env.KB_ALLOWED_HOSTS && !KB_BIND_ADDRESS.startsWith("127.")) {
    console.error(
      `Warning: the wiki service is published on ${KB_BIND_ADDRESS}, but it only answers requests that name a loopback host. ` +
        "Remote clients will be refused until KB_ALLOWED_HOSTS lists the host names they use."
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

async function findFirstFreePort(startPort, refused) {
  for (let port = startPort; port <= MAX_PORT; port += 1) {
    if (!refused.has(port) && (await isPortFree(port))) return port;
  }
  for (let port = MIN_PORT; port < startPort; port += 1) {
    if (!refused.has(port) && (await isPortFree(port))) return port;
  }
  throw new Error(`No free port found in ${MIN_PORT}-${MAX_PORT}.`);
}

// `refused` holds ports Docker would not publish although they looked free here.
async function selectPort(refused = new Set()) {
  const span = MAX_PORT - MIN_PORT + 1;
  const preferred = parsePort(process.env.KB_PORT) ?? MIN_PORT + (hashString(ROOT) % span);
  if (!FIND_FREE_PORT || (!refused.has(preferred) && (await isPortFree(preferred)))) {
    return preferred;
  }
  return findFirstFreePort(preferred + 1 <= MAX_PORT ? preferred + 1 : MIN_PORT, refused);
}

async function getHttpStatus(url, options = {}) {
  const {
    acceptStatus = (statusCode) => statusCode === 200,
    headers,
    timeoutMs = REQUEST_TIMEOUT_MS,
  } = options;

  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { ...loopbackHostHeader(url), ...headers } }, (res) => {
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
    const req = http.get(url, { headers: loopbackHostHeader(url), timeout: REQUEST_TIMEOUT_MS }, (res) => {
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
          if (health.status === "ok" && health.service === "ready") return resolve(health);
          if (health.status === "starting" && mcpRunning) return resolve(health);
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

async function waitFor(checkFn, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      await checkFn();
      return true;
    } catch {
      // Retry until the timeout expires.
    }
    await wait(POLL_INTERVAL_MS);
  }
  return false;
}

// True once the service has loaded its model and index; until then it accepts
// calls but holds them.
async function isServiceReady(mcpUrl) {
  try {
    return (await getReadyHealth(new URL("/health", mcpUrl))).status === "ok";
  } catch {
    return false;
  }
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

async function waitForEndpointReady(port, timeoutMs) {
  return waitFor(async () => {
    if (!(await isEndpointReady(port))) {
      throw new Error("endpoint not ready");
    }
  }, timeoutMs);
}

// The container's current state, or null when there is no such container.
async function getContainerState(container) {
  let output;
  try {
    output = await runDocker(["container", "inspect", container]);
  } catch (error) {
    if (isMissingContainerError(error)) return null;
    throw error;
  }
  const [details] = JSON.parse(output);
  const binding = details.NetworkSettings?.Ports?.[`${CONTAINER_PORT}/tcp`]?.[0];
  const mountSource = (destination) =>
    details.Mounts?.find((mount) => mount.Destination === destination)?.Source || null;
  const env = new Map((details.Config?.Env || []).map((entry) => {
    const [name, ...value] = entry.split("=");
    return [name, value.join("=")];
  }));
  return {
    id: details.Id,
    status: details.State?.Status,
    running: Boolean(details.State?.Running),
    finishedAt: Date.parse(details.State?.FinishedAt),
    port: Number(binding?.HostPort) || null,
    hostIp: binding?.HostIp || null,
    wikiSource: mountSource(KB_WIKI_ROOT),
    gitSource: mountSource(KB_GIT_ROOT),
    gitDir: env.get("GIT_DIR") || null,
    env,
    image: details.Config?.Image || null,
    imageId: details.Image || null,
    restartPolicy: formatRestartPolicy(details.HostConfig?.RestartPolicy),
    startToken: details.Config?.Labels?.[START_LABEL] || null,
  };
}

// The --restart value of a container, or "" for Docker's default.
function formatRestartPolicy(policy) {
  if (!policy?.Name || policy.Name === "no") return "";
  return policy.MaximumRetryCount > 0 ? `${policy.Name}:${policy.MaximumRetryCount}` : policy.Name;
}

function normalizeMountPath(value) {
  // Docker Desktop reports Windows bind sources in its Linux VM form,
  // e.g. /run/desktop/mnt/host/c/repo, for the same directory as C:\repo.
  const desktop = String(value).replace(/\\/g, "/").match(/^\/run\/desktop\/mnt\/host\/([a-zA-Z])(\/.*)?$/);
  let resolved = desktop ? `${desktop[1]}:${desktop[2] || "/"}` : path.resolve(value);
  try {
    // Clients may reach one repository through different links.
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Gone, or not a path of this system: compare it as it is written.
  }
  const normalized = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  return desktop || process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

// A container keeps its original bind mounts. If the repository was moved or
// re-created, a healthy container can still serve the old (now missing) path.
function wikiMountMatches(wikiSource, wikiPath) {
  return !wikiSource || normalizeMountPath(wikiSource) === normalizeMountPath(wikiPath);
}

function readGitFile(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function isInside(directory, file) {
  const relative = path.relative(directory, file);
  return relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
}

function isSamePath(first, second) {
  return path.relative(fs.realpathSync.native(first), fs.realpathSync.native(second)) === "";
}

// core.worktree from a git config file, without running git in the repository.
function readCoreWorktree(file) {
  let section = "";
  let worktree = null;
  for (const line of readGitFile(file).split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]*)\]/);
    if (header) section = header[1].trim().toLowerCase();
    const value = section === "core" && line.match(/^\s*worktree\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^#;]*))/i);
    if (value) worktree = (value[1] ?? value[2].trim()).replace(/\\(.)/g, "$1");
  }
  return worktree;
}

// Whether the git directory names this checkout too. Any archive can contain a
// .git file that points at another project; only git writes the way back.
function pointsBack(gitDir, isWorktree, root) {
  if (isWorktree) {
    const gitFile = readGitFile(path.join(gitDir, "gitdir"));
    return gitFile !== "" && isSamePath(path.resolve(gitDir, gitFile), path.join(root, ".git"));
  }
  const worktree = readCoreWorktree(path.join(gitDir, "config.worktree")) ?? readCoreWorktree(path.join(gitDir, "config"));
  return Boolean(worktree) && isSamePath(path.resolve(gitDir, worktree), root);
}

// In a worktree or submodule `.git` is a file naming a directory outside the
// checkout, which the container cannot see. Returns the directory to mount (the
// common dir, which contains the worktree's own) and the git environment for it.
// An ordinary checkout, an unexpected layout or a git directory that does not
// point back here gives null: nothing extra.
function resolveGitMount(root) {
  try {
    const gitFile = path.join(root, ".git");
    if (!fs.statSync(gitFile).isFile()) return null;
    const pointer = readGitFile(gitFile).match(/^gitdir:\s*(.+)$/);
    if (!pointer) return null;
    const gitDir = path.resolve(root, pointer[1]);
    if (!fs.statSync(path.join(gitDir, "HEAD")).isFile()) return null;
    // Only worktrees have a commondir file; a submodule's directory is complete.
    const commonDir = path.resolve(gitDir, readGitFile(path.join(gitDir, "commondir")));
    if (!fs.statSync(path.join(commonDir, "objects")).isDirectory()) return null;
    const [realCommonDir, realGitDir] = [commonDir, gitDir].map((directory) => fs.realpathSync.native(directory));
    // Git keeps this directory outside the checkout; inside, all of it could be made up.
    if (isInside(fs.realpathSync.native(root), realGitDir)) return null;
    if (!isInside(realCommonDir, realGitDir)) return null;
    const inside = path.relative(realCommonDir, realGitDir);
    if (!pointsBack(gitDir, inside !== "", root)) return null;
    return {
      source: commonDir,
      env: {
        GIT_DIR: path.posix.join(KB_GIT_ROOT, ...inside.split(path.sep)),
        ...(inside ? { GIT_COMMON_DIR: KB_GIT_ROOT } : {}),
        GIT_WORK_TREE: KB_REPOSITORY_ROOT,
      },
    };
  } catch {
    return null;
  }
}

function parseTimeoutMs(raw, fallback, name, { allowZero = false } = {}) {
  if (!raw) return fallback;
  const value = Number(raw);
  // Node fires a timer at once when its delay exceeds 32 bits.
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > 0x7fffffff) {
    configurationErrors.push(
      `Invalid ${name} "${raw}". Expected a ${allowZero ? "non-negative" : "positive"} integer up to ${0x7fffffff} (milliseconds).`
    );
    return fallback;
  }
  return value;
}

// The wiki directory is the one place the container may write to on the host, and
// a repository can commit it as a link. Follow every link and insist that it ends
// inside the repository; the root itself may be reached through one.
function assertWikiInsideRepository() {
  const wikiPath = path.join(ROOT, "wiki");
  let target;
  try {
    target = fs.realpathSync.native(wikiPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!fs.lstatSync(wikiPath, { throwIfNoEntry: false })) return; // created on first start
    throw new Error(`${wikiPath} is a link to ${fs.readlinkSync(wikiPath)}, which does not exist. Replace it with a directory, then run "${WIKI_KIT_COMMAND} restart .".`);
  }
  if (isInside(fs.realpathSync.native(ROOT), target)) return;
  throw new Error(
    `Refusing to use ${wikiPath}: it is a link to ${target}, outside the repository, and the wiki tools could read and change files there. ` +
      // A container started before still mounts the target under this very path.
      `Replace the link with a directory inside the repository, then run "${WIKI_KIT_COMMAND} restart .".`
  );
}

// Docker mounts a host directory when a volume "name" looks like a path.
function assertVolumeNames() {
  for (const [name, value] of [["KB_VOLUME", kbVolume], ["HF_CACHE_VOLUME", modelCacheVolume]]) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(value)) {
      throw new Error(
        `Invalid ${name} "${value}". Expected a Docker volume name (letters, digits, "_", "." and "-"), not a path.`
      );
    }
  }
}

// Why a running container cannot serve this checkout, or null when it can.
function containerMismatch(state) {
  if (!state.port) return "publishes no port";
  const wikiPath = path.join(ROOT, "wiki");
  if (!wikiMountMatches(state.wikiSource, wikiPath)) {
    return `mounts ${state.wikiSource} instead of ${wikiPath}`;
  }
  const git = resolveGitMount(ROOT);
  if (!git) return state.gitSource ? "mounts git data this checkout does not use" : null;
  const sameGit = state.gitSource &&
    normalizeMountPath(state.gitSource) === normalizeMountPath(git.source) &&
    state.gitDir === git.env.GIT_DIR;
  return sameGit ? null : `does not mount the git data in ${git.source}`;
}

function hasOtherBindAddress(state) {
  return normalizeAddress(state.hostIp) !== KB_BIND_ADDRESS;
}

// Two clients that disagree about the address would replace each other's container
// for ever, and a session that expects loopback must not use an exposed one.
function bindAddressMessage(state) {
  return (
    `KB container "${containerName}" is published on ${state.hostIp}, but this session is configured for ${KB_BIND_ADDRESS}. ` +
    "It is left running because another session may use it. Set the same KB_BIND_ADDRESS for every client of this repository, " +
    `then run \`${WIKI_KIT_COMMAND} restart .\` with that setting.`
  );
}

// True only when this repository's own container publishes the port in `mcpUrl`.
async function ownsEndpoint(mcpUrl) {
  assertWikiInsideRepository(); // a restart mounts whatever the path means now
  const state = await getContainerState(containerName);
  return Boolean(
    state?.running && !containerMismatch(state) && !hasOtherBindAddress(state) && makeUrls(state.port).mcpUrl === mcpUrl
  );
}

function settleTimeMs(state) {
  if (state.running) return NO_PORT_GRACE_MS;
  if (state.status === "created") return CREATED_GRACE_MS;
  if (state.status === "removing") return Infinity;
  const justStopped = Math.abs(Date.now() - state.finishedAt) < 5000;
  return state.status === "exited" && justStopped ? EXITED_GRACE_MS : 0;
}

// Watches whatever holds the container name until it can be judged. Other runners
// may be creating, starting or removing it at this moment, so "not running" alone
// does not make it stale. Returns { state } when it is healthy, { state, stale }
// (the reason) when it must be replaced, or null when the name is free.
async function settleContainer(deadline, ownId) {
  let observed = null;
  let observedSince = 0;
  for (;;) {
    const state = await getContainerState(containerName);
    if (!state) return null;
    if (state.running && state.port) {
      observed = null;
      const stale = containerMismatch(state);
      if (stale) return { state, stale };
      if (hasOtherBindAddress(state)) throw new Error(bindAddressMessage(state));
      const remaining = Math.max(1, deadline - Date.now());
      if (await waitForEndpointReady(state.port, Math.min(RECHECK_INTERVAL_MS, remaining))) return { state };
    } else {
      if (state.id === ownId && !state.running) {
        throw new Error(
          `KB container "${containerName}" stopped while it was starting. Run \`docker logs ${containerName}\` to see why.`
        );
      }
      const observation = `${state.id} ${state.status}`;
      if (observation !== observed) {
        observed = observation;
        observedSince = Date.now();
      }
      if (Date.now() - observedSince >= settleTimeMs(state)) {
        return { state, stale: state.running ? containerMismatch(state) : `is ${state.status}` };
      }
      await wait(POLL_INTERVAL_MS / 2);
    }
    if (Date.now() >= deadline) throw new Error(unhealthyMessage(state.port));
  }
}

function unhealthyMessage(port) {
  return `KB container "${containerName}"${port ? ` on port ${port}` : ""} did not become healthy within ${HEALTH_TIMEOUT_MS}ms`;
}

const imageWarnings = new Set();

// Attaching keeps whatever image the container was created from. Say so instead
// of replacing it: other sessions may be using it.
async function warnAboutImage(state) {
  if (!state.image || state.image === IMAGE || imageWarnings.has(state.id)) return;
  imageWarnings.add(state.id);
  try {
    const configured = await runDocker(["image", "inspect", "--format", "{{.Id}}", IMAGE]);
    if (configured.trim() === state.imageId) return; // two names for one image
  } catch {
    // Not pulled yet, so it cannot be the image that is running.
  }
  console.error(
    `Warning: KB container "${containerName}" runs image ${state.image}, but this session is configured for ${IMAGE}. ` +
      "Its tools and results may differ. To replace it, run in the repository root: " +
      `${WIKI_KIT_COMMAND} restart .` +
      (process.env.KB_IMAGE ? " (with the same KB_IMAGE set)" : "")
  );
}

const settingsWarnings = new Set();

// The same for service settings: the container keeps those it was created with.
function warnAboutSettings(state) {
  if (settingsWarnings.has(state.id)) return;
  const show = (value) => value || "not set";
  const differences = serviceSettings().flatMap(([name, wanted]) => {
    const actual = state.env.get(name);
    // The runner always passes the settings that have a default here.
    if (actual === undefined && !OPTIONAL_SERVICE_ENV.includes(name)) return [];
    return (actual || "") === (wanted || "") ? [] : [`${name}=${show(actual)} (this session: ${show(wanted)})`];
  });
  if (differences.length === 0) return;
  settingsWarnings.add(state.id);
  console.error(
    `Warning: KB container "${containerName}" was started with other settings: ${differences.join(", ")}. ` +
      `To apply this session's settings, run in the repository root with them set: ${WIKI_KIT_COMMAND} restart .`
  );
}

function isMissingContainerError(error) {
  return /no such (?:object|container)/i.test(String(error?.message || error));
}

async function ensureDockerDaemon() {
  let lastError;
  const deadline = Date.now() + DOCKER_DAEMON_TIMEOUT_MS;
  do {
    try {
      // A daemon that accepts the connection may still never answer, and a busy one
      // answers late: give one try all the time there is, and the CLI time to start.
      await runDocker(["info", "--format", "{{.ServerVersion}}"], {
        timeoutMs: Math.max(deadline - Date.now(), 2000),
      });
      return;
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new Error("Docker CLI was not found. Install Docker Desktop (or Docker Engine) and ensure docker is on PATH.", { cause: error });
      }
      if (!isDockerDaemonUnavailable(error)) throw error;
      // A refusal says more than a last try that the limit cut off.
      if (!lastError || error.code !== "ETIMEDOUT") lastError = error;
    }
    if (Date.now() >= deadline) break;
    await wait(POLL_INTERVAL_MS);
  } while (Date.now() < deadline);

  throw lastError;
}

// Always removes by ID: the name may already belong to a newer container. Without
// `force` Docker refuses if the container has started running since it was judged.
async function removeContainerById(id, { force }) {
  try {
    await runDocker(["rm", ...(force ? ["-f"] : []), id], { timeoutMs: DOCKER_REMOVE_TIMEOUT_MS });
  } catch (error) {
    if (isMissingContainerError(error) || /already in progress/i.test(error.message)) return;
    if (!force && /container is (?:running|paused|restarting)/i.test(error.message)) return;
    throw error;
  }
}

// Lifecycle stop/restart: removes the container that holds the name now and waits
// until it is gone.
async function removeNamedContainer() {
  const current = await getContainerState(containerName);
  if (!current) return;
  await removeContainerById(current.id, { force: true });
  const deadline = Date.now() + DOCKER_REMOVE_TIMEOUT_MS;
  while ((await getContainerState(current.id)) !== null) {
    if (Date.now() >= deadline) throw new Error(`KB container "${containerName}" could not be removed`);
    await wait(POLL_INTERVAL_MS);
  }
}

// Pull the pinned image explicitly when it is not present locally, so progress
// goes to stderr and a failure names the image instead of surfacing as a
// generic `docker run` error.
async function ensureImage() {
  try {
    await runDocker(["image", "inspect", IMAGE]);
    return;
  } catch (error) {
    if (error?.code === "ENOENT" || isDockerDaemonUnavailable(error)) throw error;
  }
  process.stderr.write(`Pulling ${IMAGE} (first start only)...\n`);
  try {
    await runDocker(["pull", IMAGE], { echo: true, timeoutMs: 0 });
  } catch (error) {
    throw new Error(
      `Could not pull the wiki image ${IMAGE}. Check network access and that this version is published, or set KB_IMAGE to a local image. ${error.message}`,
      { cause: error }
    );
  }
}

// Everything that can fail or take long before an existing container is touched.
async function prepareStart() {
  if (KB_RESTART_POLICY && !/^(no|always|unless-stopped|on-failure(:\d+)?)$/.test(KB_RESTART_POLICY)) {
    throw new Error(
      `Invalid KB_RESTART_POLICY "${KB_RESTART_POLICY}". Expected no, always, unless-stopped, or on-failure[:max].`
    );
  }
  // The wiki is bind-mounted into the container; create it so Docker does not
  // create a root-owned directory on first start.
  fs.mkdirSync(path.join(ROOT, "wiki"), { recursive: true });
  await ensureImage();
}

// When reranking is enabled with a host model directory, mount it read-only so
// the container can load the cross-encoder without baking it into the image.
const CONTAINER_RERANKER_PATH = "/opt/reranker";
function mountsReranker() {
  const enabled = ["1", "true", "yes", "on"].includes(KB_RERANKER.trim().toLowerCase());
  return enabled && KB_RERANKER_MODEL_PATH.trim() !== "";
}

// The settings this session wants the service to have; undefined means not passed.
function serviceSettings() {
  return [
    ["KB_EMBEDDING_MODEL", KB_EMBEDDING_MODEL],
    ["KB_CHUNK_TOKENS", KB_CHUNK_TOKENS],
    ["KB_TOP_K", KB_TOP_K],
    ["KB_MIN_RELEVANCE", KB_MIN_RELEVANCE],
    ["KB_EVIDENCE_MAX_ANCHORS", KB_EVIDENCE_MAX_ANCHORS],
    ["KB_MERGE_ADJACENT_WINDOW", KB_MERGE_ADJACENT_WINDOW],
    ["KB_WATCH_INTERVAL_SECONDS", KB_WATCH_INTERVAL_SECONDS],
    ["KB_HYBRID_SEARCH", KB_HYBRID_SEARCH],
    ["KB_LEXICAL_CANDIDATES", KB_LEXICAL_CANDIDATES],
    ["KB_RRF_K", KB_RRF_K],
    ["KB_DENSE_WEIGHT", KB_DENSE_WEIGHT],
    ["KB_LEXICAL_WEIGHT", KB_LEXICAL_WEIGHT],
    ["KB_LEXICAL_MIN_SCORE", KB_LEXICAL_MIN_SCORE],
    ["KB_EVIDENCE_CHANGED_PENALTY", KB_EVIDENCE_CHANGED_PENALTY],
    ["KB_RERANKER", KB_RERANKER],
    ["KB_RERANKER_MODEL_PATH", mountsReranker() ? CONTAINER_RERANKER_PATH : KB_RERANKER_MODEL_PATH],
    ["KB_RERANKER_TOP_N", KB_RERANKER_TOP_N],
    ...OPTIONAL_SERVICE_ENV.map((name) => [name, process.env[name] || undefined]),
  ];
}

// Creates and starts the container. Returns its ID, or null when another container
// already has the name. One command does both, so that a runner whose client leaves
// in between still ends up with a started container.
async function startContainer(port, restartPolicy) {
  const wikiPath = path.join(ROOT, "wiki");
  const gitMount = resolveGitMount(ROOT);
  const dockerArgs = [
    "run",
    "-d",
    "--name",
    containerName,
    "--label",
    `${START_LABEL}=${START_TOKEN}`,
    ...(restartPolicy ? ["--restart", restartPolicy] : []),
    // Defense in depth; service-level dumpability protection also covers piped cores.
    "--ulimit",
    "core=0:0",
    "-p",
    dockerPublishArgument(port),
    ...[
      ["KB_WIKI_ROOT", KB_WIKI_ROOT],
      ["KB_REPOSITORY_ROOT", KB_REPOSITORY_ROOT],
      ["KB_ROOT", KB_ROOT],
      ...serviceSettings().filter(([, value]) => value !== undefined),
    ].flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    ...Object.entries(gitMount?.env || {}).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    "-v",
    `${wikiPath}:${KB_WIKI_ROOT}`,
    "-v",
    `${ROOT}:${KB_REPOSITORY_ROOT}:ro`,
    ...(gitMount ? ["-v", `${gitMount.source}:${KB_GIT_ROOT}:ro`] : []),
    "-v",
    `${kbVolume}:${KB_ROOT}`,
    "-v",
    `${modelCacheVolume}:${MODEL_CACHE_ROOT}`,
  ];
  if (mountsReranker()) {
    dockerArgs.push(
      "-v",
      `${path.resolve(KB_RERANKER_MODEL_PATH)}:${CONTAINER_RERANKER_PATH}:ro`
    );
  }
  dockerArgs.push(IMAGE);
  try {
    // No time limit: the first start copies the model into a new volume here.
    return (await runDocker(dockerArgs, { echo: true, timeoutMs: 0 })).trim();
  } catch (error) {
    if (/container name .* is already in use/i.test(error.message)) return null;
    throw error;
  }
}

function isPortBusyError(error) {
  return /port is already allocated|address already in use|ports are not available|access a socket in a way forbidden|only one usage of each socket address/i
    .test(error.message);
}

function isDockerDaemonUnavailable(error) {
  if (error?.code === "ETIMEDOUT") return true;
  const message = String(error?.message || error).toLowerCase();
  return [
    "failed to connect to the docker api",
    "dockerdesktoplinuxengine",
    "docker daemon is not running",
    "cannot connect to the docker daemon",
    "is the docker daemon running",
    "error during connect",
  ].some(fragment => message.includes(fragment));
}

function dockerUnavailableMessage(error) {
  return [
    ...(error.code === "ETIMEDOUT"
      ? ["Docker is slow to answer: it is still starting, or this machine is busy.", "Keep this agent session open; wiki-manager will retry automatically."]
      : [
          "Docker Desktop's Linux engine is unavailable.",
          "Start Docker Desktop (or wait for it to finish starting), then keep this agent session open; wiki-manager will retry automatically.",
        ]),
    ...(process.env.DOCKER_HOST ? ["DOCKER_HOST is set, so docker connects to that address; check or unset it."] : []),
    `Docker detail: ${error.message}`,
  ].join(" ");
}

// The restart policy of a container this process replaced, for its replacement:
// `start --keep-warm` must outlive the container it was given to.
let inheritedRestartPolicy = "";

// Attaches to this repository's container, creating or replacing it when needed.
// Any number of runners may do this at once: whoever creates the name wins and the
// others wait for that container. Returns the MCP URL of the healthy service.
async function ensureContainer({ allowStart = true } = {}) {
  const refusedPorts = new Set();
  let deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let prepared = false;
  let ownId = null;
  assertVolumeNames();
  assertWikiInsideRepository();
  for (;;) {
    const found = await settleContainer(deadline, ownId);
    if (found && !found.stale) {
      try {
        assertWikiInsideRepository(); // a link may have been put there meanwhile
      } catch (error) {
        if (found.state.id === ownId) await removeContainerById(ownId, { force: true });
        throw error;
      }
      if (inheritedRestartPolicy && !KB_RESTART_POLICY && !found.state.restartPolicy) {
        // Another runner created the replacement without having seen the old one.
        await runDocker(["update", "--restart", inheritedRestartPolicy, found.state.id]);
      }
      inheritedRestartPolicy = "";
      await warnAboutImage(found.state);
      warnAboutSettings(found.state);
      return makeUrls(found.state.port).mcpUrl;
    }
    if (!allowStart) {
      throw new Error(
        `KB container "${containerName}" is not already running and healthy; attach-only diagnostics will not start or replace it`
      );
    }
    if (!prepared) {
      await prepareStart();
      prepared = true;
      deadline = Date.now() + HEALTH_TIMEOUT_MS; // a first image pull does not count
    }
    if (found) {
      console.error(`KB container "${containerName}" ${found.stale}; recreating it.`);
      inheritedRestartPolicy = found.state.restartPolicy || inheritedRestartPolicy;
      await removeContainerById(found.state.id, { force: found.state.running });
      continue;
    }
    if (Date.now() >= deadline) throw new Error(unhealthyMessage());

    const port = await selectPort(refusedPorts);
    try {
      ownId = await startContainer(port, KB_RESTART_POLICY || inheritedRestartPolicy);
      if (ownId) deadline = Date.now() + HEALTH_TIMEOUT_MS;
      else await wait(POLL_INTERVAL_MS);
    } catch (error) {
      if (isMissingContainerError(error)) continue; // another runner judged it abandoned
      if (isDockerDaemonUnavailable(error)) throw error;
      // A container that could not start keeps the name; free it for the next try.
      const failed = await getContainerState(containerName);
      if (failed?.startToken === START_TOKEN) await removeContainerById(failed.id, { force: true });
      if (!isPortBusyError(error)) {
        throw new Error(`Unable to start KB container "${containerName}": ${error.message}`, { cause: error });
      }
      refusedPorts.add(port);
      if (FIND_FREE_PORT && refusedPorts.size < MAX_PORT_ATTEMPTS) continue;
      throw new Error(
        `Port ${port} on ${KB_BIND_ADDRESS} is already in use by another program or container, so the wiki container could not start. ` +
          `Stop that program or set KB_PORT to a free port${FIND_FREE_PORT ? "" : " (KB_FIND_FREE_PORT=0 turns off the search for one)"}. ` +
          `Docker detail: ${error.message}`,
        { cause: error }
      );
    }
  }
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

function postMcpJson(
  mcpUrl,
  jsonText,
  sessionId,
  { timeoutMs = SERVICE_TIMEOUT_MS, protocolVersion, signal, onFlushed } = {}
) {
  return new Promise((resolve, reject) => {
    const url = new URL(mcpUrl);
    const headers = {
      ...loopbackHostHeader(url),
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
      onFlushed?.();
      if (error) reject(error);
      else resolve(response);
    }

    const req = http.request(
      {
        // A URL keeps the brackets of an IPv6 address; the Linux resolver refuses them.
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port,
        path: url.pathname + url.search,
        method: "POST",
        headers,
        signal,
        // A reused connection can close under the request, which leaves unknown
        // whether it arrived. On a new one, a refusal proves that it did not.
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", (error) => finish(error));
        res.on("aborted", () => finish(Object.assign(new Error("MCP HTTP response aborted"), { code: "ECONNRESET" })));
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
    if (onFlushed) req.on("finish", onFlushed);
    // A socket inactivity timeout resets on SSE keepalives. Use a wall-clock
    // deadline so one unfinished response cannot wedge the entire stdio queue.
    deadline = setTimeout(() => {
      const error = Object.assign(
        new Error(`MCP HTTP request timeout after ${Math.round(timeoutMs / 1000)}s`),
        { code: "ETIMEDOUT" }
      );
      finish(error);
      req.destroy(error);
    }, timeoutMs);
    req.write(jsonText, "utf8");
    req.end();
  });
}

// Raised instead of an error reply when the service is gone from its address (or
// something else answers there) and the request was certainly not executed, so the
// caller may attach again and send it once more.
class BackendLostError extends Error {}

// A connection that was never established carried no request.
const isUndelivered = (error) => error?.syscall === "connect";
const isDisconnected = (error) => ["ECONNRESET", "EPIPE"].includes(error?.code);

const READ_ONLY_TOOLS = new Set(
  manifest.TOOLS.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name)
);

// A client's own reply to the service has an ID too, but nobody answers it.
function expectsReply(message) {
  return Object.hasOwn(message, "id") && typeof message.method === "string";
}

function isReadOnly(request) {
  return request.method !== "tools/call" || READ_ONLY_TOOLS.has(request.params?.name);
}

// Stateful HTTP sessions can expire independently of the stdio client. Keep
// renewal private to the bridge; never replay a possibly executed mutation after
// a network error or timeout. Only HTTP 404 and a connection that was never
// established guarantee that the service did not run the request.
//
// `options.recoverable` makes the handler throw BackendLostError where attaching
// again is safe. `options.ownsEndpoint` is asked about every new session before it
// is used, because another repository's service may have taken over the port. Asked
// after the handshake, the answer holds: no other service knows this session.
// `control` belongs to one request. The caller sets `cancelled`, `signal` and
// `deadline`; the handler sets `flushed` (settles once the request is on its way)
// and `reattach`.
function createMcpMessageHandler(mcpUrl, writeJson, options = {}) {
  let sessionId = null;
  let protocolVersion;
  let initializeRequest;
  let needsSessionRenewal = false;
  let serviceReady = !options.isServiceReady;

  // The service answered, but not as this service does: it may be another one.
  function unexpectedResponse(message) {
    return Object.assign(new Error(message), { unexpectedResponse: true });
  }

  function messages(response) {
    const contentType = String(response.headers["content-type"] || "");
    const bodies = contentType.includes("text/event-stream")
      ? parseSseMessages(response.body)
      : response.body.trim() ? [response.body] : [];
    try {
      return bodies.map(body => JSON.parse(body));
    } catch (error) {
      throw unexpectedResponse(error.message);
    }
  }

  async function send(request, session = sessionId, extra = {}) {
    return postMcpJson(mcpUrl, JSON.stringify(request), session, { ...options, protocolVersion, ...extra });
  }

  async function confirmOwner() {
    if (options.ownsEndpoint && !(await options.ownsEndpoint(mcpUrl))) {
      throw new BackendLostError("The wiki service of this repository is no longer at its address");
    }
  }

  // A service that is still loading holds calls until it is ready, so they get
  // what is left of the warm-up budget instead of the normal limit.
  async function requestTimeoutMs(control) {
    const normal = options.timeoutMs ?? SERVICE_TIMEOUT_MS;
    if (!serviceReady) serviceReady = await options.isServiceReady(mcpUrl);
    return serviceReady ? normal : Math.max(normal, (control.deadline ?? 0) - Date.now());
  }

  async function sendRequest(request, control) {
    const timeoutMs = await requestTimeoutMs(control);
    if (control.cancelled) throw new Error("cancelled");
    control.delivering = true;
    control.flushed = new Promise((resolve) => { control.markFlushed = resolve; });
    const response = await send(request, sessionId, {
      timeoutMs, signal: control.signal, onFlushed: control.markFlushed,
    });
    control.delivering = response.statusCode !== 404; // 404 rejects the session, not the call
    return response;
  }

  function checkResponse(response, request) {
    if (response.statusCode === 413) {
      const size = (Buffer.byteLength(JSON.stringify(request)) / 1e6).toFixed(1);
      throw new Error(
        `MCP HTTP 413: the request (${size} MB) is too large for the wiki service and was not applied. Split the content into smaller notes.`
      );
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw unexpectedResponse(`MCP HTTP ${response.statusCode}`);
    }
    const parsed = messages(response);
    if (expectsReply(request)) {
      const reply = parsed.find(message => message.id === request.id &&
        (Object.hasOwn(message, "result") || Object.hasOwn(message, "error")));
      if (!reply) {
        // A service that is being stopped ends the response properly, but early.
        throw Object.assign(
          unexpectedResponse("MCP HTTP response did not contain the matching request ID"),
          { code: "ECONNRESET" }
        );
      }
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
    serviceReady = !options.isServiceReady; // a lost session usually means a restart
    const response = await send(initializeRequest, null);
    await confirmOwner();
    const { reply } = checkResponse(response, initializeRequest);
    if (reply.error) throw new Error("MCP session reinitialization failed");
    rememberSession(response, reply);
    checkResponse(await send({ jsonrpc: "2.0", method: "notifications/initialized" }), {});
    needsSessionRenewal = false;
  }

  // What the client is told when it is unknown whether the service ran the call.
  function describeFailure(error, request, control) {
    const message = error.message || String(error);
    if (!control.delivering || !(error.code === "ETIMEDOUT" || isDisconnected(error))) return message;
    const reason = error.code === "ETIMEDOUT"
      ? message
      : `The connection to the wiki service closed before it answered (${message})`;
    return isReadOnly(request)
      ? `${reason}. Retry the call.`
      : `${reason}. The change may still have been applied; check with wiki_read or wiki_tree before repeating it.`;
  }

  async function handleMessage(jsonText, control = {}) {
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
      let response = await sendRequest(request, control);
      if (initializing) await confirmOwner();
      if (response.statusCode === 404 && sessionId && !initializing) {
        needsSessionRenewal = true;
        await renewSession();
        // Renewal already delivered this notification to the new session.
        if (request.method === "notifications/initialized") return;
        response = await sendRequest(request, control);
      }
      if (response.statusCode === 404 && sessionId && !initializing) needsSessionRenewal = true;
      const { parsed, reply } = checkResponse(response, request);
      if (initializing && reply?.result) {
        initializeRequest = request;
        rememberSession(response, reply);
      }
      // HTTP errors often use id:null or id:"server-error". Never pass those
      // through as replies: the stdio client's pending request would time out.
      if (reply && !control.cancelled) {
        for (const message of parsed) {
          if (typeof message.method === "string" || !Object.hasOwn(message, "id") || message === reply) {
            writeJson(JSON.stringify(message));
          }
        }
      }
    } catch (error) {
      if (control.cancelled) return;
      if (options.recoverable) {
        if (error instanceof BackendLostError) throw error;
        const repeatable = !control.delivering || isReadOnly(request);
        if (isUndelivered(error) || (isDisconnected(error) && repeatable)) {
          throw new BackendLostError(`Lost the connection to the wiki service (${error.message})`, { cause: error });
        }
      }
      // Nothing is resent here, but the next call should find the service afresh.
      control.reattach = isDisconnected(error) || error.unexpectedResponse === true;
      if (request && expectsReply(request)) {
        writeJson(JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32000, message: describeFailure(error, request || {}, control) },
        }));
      } else {
        console.error(`wiki-manager: ${error.message || String(error)}`);
      }
    }
  }

  // Tells the service to stop a request that it already has.
  async function cancel(notification) {
    try {
      await send(notification, sessionId, { timeoutMs: CANCEL_GRACE_MS });
    } catch {
      // The reply is dropped either way.
    }
  }

  return Object.assign(handleMessage, { cancel });
}

// Reads newline-delimited or Content-Length framed JSON-RPC from stdin and hands
// each message to the handler, which owns the ordering.
function startStdioBridge(createHandler) {
  if (bridgeStarted) return;
  bridgeStarted = true;

  let buffer = Buffer.alloc(0);
  let pendingLength = null;
  const decoder = new StringDecoder("utf8");
  let inputMode = null; // "framed" | "ndjson"
  const handler = createHandler((jsonText) => {
    const writeJson = inputMode === "framed" ? writeFramedJson : writeNdjson;
    writeJson(jsonText);
  });

  function dispatch(jsonText) {
    handler.handle(jsonText).catch((err) => {
      console.error(err?.message || String(err));
    });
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
        } else if (/^content-[a-z]+\s*:/i.test(trimmed)) {
          inputMode = "framed";
        } else {
          // Neither format: report the line and keep looking, so stray output
          // before the first message cannot block the ones after it.
          const lf = buffer.indexOf("\n");
          if (lf === -1) break;
          const line = buffer.slice(0, lf).toString("utf8").trim();
          buffer = buffer.slice(lf + 1);
          if (line) dispatch(line);
          continue;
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
          if (headerText.trim()) dispatch(headerText);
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
    handler.idle().finally(() => shutdown().catch(() => process.exit(1)));
  });
}

// Plain GET of the service's /changes with a wall-clock deadline; rejects on a
// non-2xx status or a body that is not JSON.
function getChangesJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: loopbackHostHeader(url) }, (res) => {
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
// `changesUrl` may be a function; null means there is no service to ask right now.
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
    const target = typeof changesUrl === "function" ? changesUrl() : changesUrl;
    if (!target) return;
    const url = new URL(target);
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
    `Recovery: in the repository root run \`${WIKI_KIT_COMMAND} start .\` ` +
    `(or \`${WIKI_KIT_COMMAND} doctor . --live\` to diagnose), then retry. ` +
    "A client that listed no wiki_* tools needs a new session (or /mcp reconnect) to get them."
  );
}

// The IDs to answer when `message` is not a single JSON-RPC message (null when
// none is known), or null when it is one.
function invalidRequestIds(message) {
  const usableId = (value) => (["string", "number"].includes(typeof value?.id) ? value.id : null);
  if (Array.isArray(message)) {
    const ids = message.map(usableId).filter((id) => id !== null);
    return ids.length > 0 ? ids : [null];
  }
  const isObject = message !== null && typeof message === "object";
  if (isObject && (typeof message.method === "string" || "result" in message || "error" in message)) return null;
  return [usableId(message)];
}

// Answers initialize, ping, tools/list and resources/templates/list from the static manifest right away,
// starts the container in the background and holds tool calls until it is ready.
// A call that is still waiting after `warmupTimeoutMs` gets a "warming up" error
// instead of a host-level timeout; the next call retries a failed warm-up.
// When the service disappears later, the same warm-up attaches again.
// `passThrough` is for a service that was attached before the bridge started: its
// own initialize reply is forwarded, with only the update notice added, and the
// bridge sends no resource notices.
// `updateNotice` leads the instructions and, once a session, ends a tool result.
function createWarmingHandler(warmUp, writeJson, options = {}) {
  const warmupTimeoutMs = options.warmupTimeoutMs ?? WARMUP_TIMEOUT_MS;
  const passThrough = Boolean(options.passThrough);
  const bridgeOptions = { recoverable: true, isServiceReady, ...options.bridgeOptions };
  let phase = "idle"; // idle | starting | ready | failed
  let warmPromise = null;
  let lastError = null;
  let backend = null; // real handler once the service is attached
  let backendUrl = null;
  let suppressBackendOutput = false;
  let clientInitialize = null;
  let clientInitialized = false;
  let backendQueue = Promise.resolve();
  const pending = new Map(); // request ID -> its queue entry, until it is answered
  let forwardedInitialize = null; // { id } while a forwarded re-initialize awaits its reply
  let unsentNotice = options.updateNotice; // until a tool result has carried it
  const subscriptions = new Set();
  const changePollMs = passThrough ? 0 : options.changePollMs ?? CHANGE_POLL_MS;
  let changePoller = null;

  const reply = (id, result) => writeJson(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const fail = (id, code, message) =>
    writeJson(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));

  // One poller per bridge: it turns the service's change log into resource
  // notices. A retried warm-up keeps the poller it already has.
  function startChangePoller() {
    if (changePoller || changePollMs <= 0) return;
    changePoller = createChangePoller({
      changesUrl: () => (phase === "ready" ? new URL("/changes", backendUrl) : null),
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
            else writeJson(withUpdateNotice(completeInitializeReply(text)));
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
        backendUrl = mcpUrl;
        phase = "ready";
        startChangePoller();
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

  // The notice leads the instructions of every handshake.
  function withNoticeFirst(instructions) {
    if (!options.updateNotice) return instructions;
    return instructions ? `${options.updateNotice}\n\n${instructions}` : options.updateNotice;
  }

  // The service knows neither the bridge's resource notices nor the newer version;
  // the forwarded initialize reply (matched by id) must still carry what applies.
  function completeInitializeReply(text) {
    if (!forwardedInitialize) return text;
    try {
      const message = JSON.parse(text);
      if (message?.id !== forwardedInitialize.id || !message.result) return text;
      forwardedInitialize = null;
      if (!passThrough) {
        message.result.capabilities = {
          ...message.result.capabilities,
          resources: { ...message.result.capabilities?.resources, ...manifest.RESOURCE_CAPABILITIES },
        };
      }
      message.result.instructions = withNoticeFirst(message.result.instructions);
      return JSON.stringify(message);
    } catch {
      return text;
    }
  }

  // A client may show the model no instructions, so the first successful tool
  // result says it too, in a block of its own: the others may be parsed as JSON.
  function withUpdateNotice(text) {
    if (!unsentNotice) return text;
    const message = JSON.parse(text);
    const { result } = message;
    if (pending.get(message.id)?.request.method !== "tools/call") return text;
    if (result?.isError || !Array.isArray(result?.content)) return text;
    result.content.push({ type: "text", text: unsentNotice });
    unsentNotice = undefined;
    return JSON.stringify(message);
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

  async function waitUntilReady(entry) {
    if (phase === "failed") begin(); // retry once per call after a failure
    const remaining = Math.max(0, entry.deadline - Date.now());
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), remaining); });
    try {
      return await Promise.race([begin().then(() => "ready", () => "failed"), timeout, entry.whenCancelled]);
    } finally {
      clearTimeout(timer);
    }
  }

  // The service is gone; the next request that needs it starts a new warm-up.
  function dropBackend(lost) {
    if (backend !== lost) return;
    backend = null;
    phase = "idle";
  }

  function negotiate(requested) {
    return manifest.SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : manifest.SUPPORTED_PROTOCOL_VERSIONS[0];
  }

  function answerInitialize(request) {
    begin();
    reply(request.id, {
      protocolVersion: negotiate(request.params?.protocolVersion),
      capabilities: { tools: { listChanged: false }, resources: manifest.RESOURCE_CAPABILITIES },
      serverInfo: manifest.SERVER_INFO,
      instructions: withNoticeFirst(manifest.INSTRUCTIONS),
    });
  }

  // Sends one queued message, attaching again and repeating it once if the
  // service turns out to be gone and is certain not to have run it.
  async function execute(entry) {
    const { request, jsonText } = entry;
    for (let attempt = 1; ; attempt += 1) {
      // Only a request is worth starting the service for.
      if (!expectsReply(request) && !(backend && phase === "ready")) return;
      const outcome = backend && phase === "ready" ? "ready" : await waitUntilReady(entry);
      if (entry.cancelled) return;
      if (outcome !== "ready") {
        if (!expectsReply(request)) return;
        const text = warmingMessage(outcome === "timeout");
        if (request.method === "tools/call") {
          reply(request.id, { content: [{ type: "text", text }], isError: true });
        } else {
          fail(request.id, -32000, text);
        }
        return;
      }
      const current = backend;
      entry.backend = current;
      try {
        await current(jsonText, entry);
        if (entry.reattach) dropBackend(current);
        return;
      } catch (error) {
        if (!(error instanceof BackendLostError)) throw error;
        dropBackend(current);
        entry.flushed = null; // no service has this request any more
        if (entry.cancelled) return;
        if (request.method === "initialize") {
          answerInitialize(request);
          return;
        }
        if (attempt > 1) {
          fail(request.id, -32000, `${error.message}. ${recoveryCommands()}`);
          return;
        }
        if (expectsReply(request)) console.error(`wiki-manager: ${error.message}. Attaching again.`);
      }
    }
  }

  function forward(request, jsonText) {
    const abort = new AbortController();
    const entry = { request, deadline: Date.now() + warmupTimeoutMs, jsonText, cancelled: false, signal: abort.signal, abort };
    entry.whenCancelled = new Promise((resolve) => { entry.wake = () => resolve("cancelled"); });
    if (expectsReply(request)) pending.set(request.id, entry);
    backendQueue = backendQueue
      .then(() => execute(entry))
      .catch((error) => {
        console.error(`wiki-manager: ${error?.message || String(error)}`);
      })
      .finally(() => {
        if (pending.get(request.id) === entry) pending.delete(request.id);
      });
    return backendQueue;
  }

  // A cancelled request gets no reply. One that is still queued is never sent; one
  // that the service already has is cancelled there, ahead of the queue.
  function cancelRequest(notification) {
    const entry = pending.get(notification.params?.requestId);
    if (!entry || entry.cancelled || entry.request.method === "initialize") return;
    entry.cancelled = true;
    entry.wake();
    if (!entry.flushed) return;
    entry.flushed.then(() => entry.backend.cancel(notification));
    setTimeout(() => entry.abort.abort(), CANCEL_GRACE_MS).unref();
  }

  async function handle(jsonText) {
    let request;
    try {
      request = JSON.parse(jsonText);
    } catch {
      fail(null, -32700, "Parse error: expected one JSON-RPC message per line");
      return;
    }
    const rejected = invalidRequestIds(request);
    if (rejected) {
      const reason = Array.isArray(request)
        ? "batches are not supported, send one message at a time"
        : "expected a JSON-RPC message object with a method";
      for (const id of rejected) fail(id, -32600, `Invalid Request: ${reason}`);
      return;
    }
    if (request.method === "notifications/cancelled") {
      cancelRequest(request);
      return;
    }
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
      unsentNotice = options.updateNotice;
      subscriptions.clear();
      // A new handshake discards any earlier backend session state.
      if (backend && phase === "ready") {
        forwardedInitialize = { id: request.id };
        await forward(request, jsonText);
        forwardedInitialize = null;
      } else {
        answerInitialize(request);
      }
      return;
    }
    if (request.method === "notifications/initialized") {
      clientInitialized = true;
      if (backend && phase === "ready") await forward(request, jsonText);
      return;
    }
    // Subscriptions live in the bridge (it sends the notices), never in the service.
    if (!passThrough && (request.method === "resources/subscribe" || request.method === "resources/unsubscribe") && hasId) {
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

function setResourceNames() {
  const resourceNames = deriveResourceNames(ROOT);
  kbVolume = resourceNames.kbVolume;
  modelCacheVolume = resourceNames.hfCacheVolume;
  containerName = resourceNames.containerName;
}

async function withDocker(action) {
  setResourceNames();
  try {
    await ensureDockerDaemon();
    return await action();
  } catch (error) {
    if (!isDockerDaemonUnavailable(error)) throw error;
    throw new Error(dockerUnavailableMessage(error), { cause: error });
  }
}

function warmUpService(options) {
  return withDocker(() => ensureContainer(options));
}

// The notice comes from what an earlier start learned, so no reply waits for npm.
// The request made here serves the next one, and the exit on stdin end drops it.
function checkForUpdate() {
  if (!isUpdateCheckEnabled(process.env)) return undefined;
  const currentVersion = COMPATIBILITY.wikiKitVersion;
  const version = availableUpdate({ currentVersion, key: repositoryKey(ROOT) });
  refreshRelease(); // never rejects
  return version ? updateNotice({ currentVersion, version }) : undefined;
}

async function main() {
  process.on("SIGINT", () => {
    shutdown().catch(() => process.exit(1));
  });
  process.on("SIGTERM", () => {
    shutdown().catch(() => process.exit(1));
  });

  if (configurationErrors.length > 0) throw new Error(configurationErrors.join("\n"));
  validateBindAddress();

  const lifecycleCommand = (process.env.KB_LIFECYCLE_COMMAND || "").trim().toLowerCase();
  if (lifecycleCommand && !["start", "stop", "restart"].includes(lifecycleCommand)) {
    throw new Error(`Unknown KB_LIFECYCLE_COMMAND: ${lifecycleCommand}`);
  }

  if (lifecycleCommand) {
    if (lifecycleCommand !== "start") await withDocker(removeNamedContainer);
    if (lifecycleCommand !== "stop") await warmUpService();
    return;
  }

  // Normal MCP launch: answer the host immediately, warm the container up in
  // the background. Attach-only diagnostics stay blocking, like the lifecycle
  // commands, so their exit code reports the outcome.
  const attachOnly = process.env.KB_ATTACH_ONLY === "1";
  const warmUp = () => warmUpService({ allowStart: !attachOnly });
  const bridgeOptions = { ownsEndpoint };
  // Attach-only diagnostics have no agent to tell.
  const notice = attachOnly ? undefined : checkForUpdate();
  if (!attachOnly && LAZY_INIT) {
    startStdioBridge((writeJson) => {
      const handler = createWarmingHandler(warmUp, writeJson, { bridgeOptions, updateNotice: notice });
      handler.begin();
      return handler;
    });
    return;
  }

  let attachedUrl = await warmUp();
  const takeAttachedUrl = () => {
    const mcpUrl = attachedUrl;
    attachedUrl = null; // a later warm-up means the service was lost
    return mcpUrl || warmUp();
  };
  startStdioBridge((writeJson) => {
    const handler = createWarmingHandler(takeAttachedUrl, writeJson, {
      bridgeOptions, passThrough: true, updateNotice: notice,
    });
    handler.begin();
    return handler;
  });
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
