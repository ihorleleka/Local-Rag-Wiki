"use strict";

// A `docker` command for tests that need the real runner process but no Docker.
// The executable forwards its arguments to an in-memory engine in the test
// process; a started container is a small HTTP server that speaks enough of the
// wiki service's protocol for the bridge.
const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const RUNNER_PATH = path.join(__dirname, "..", "..", "runtime", "run-wiki-manager.mcp.js");

function callEngine(args, execPath) {
  const request = http.request(process.env.FAKE_DOCKER_URL, { method: "POST" }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { body += chunk; });
    res.on("end", () => {
      const { code, stdout, stderr } = JSON.parse(body);
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
      process.exitCode = code;
    });
  });
  request.on("error", () => process.exit(1));
  request.end(JSON.stringify({ args, execPath }));
}

// Windows can only spawn an .exe without a shell, so docker.exe is a copy of
// node.exe that NODE_OPTIONS makes load this file before anything else.
if (/^docker(\.exe)?$/i.test(path.basename(process.execPath))) {
  const args = [path.basename(process.argv[1]), ...process.argv.slice(2)];
  const env = { ...process.env, FAKE_DOCKER_EXEC_PATH: process.execPath };
  delete env.NODE_OPTIONS;
  const result = spawnSync(env.FAKE_DOCKER_NODE, [__filename, ...args], { stdio: "inherit", env, windowsHide: true });
  process.exit(result.status ?? 1);
} else if (require.main === module) {
  callEngine(process.argv.slice(2), process.env.FAKE_DOCKER_EXEC_PATH || "");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function installExecutable(directory) {
  fs.mkdirSync(directory, { recursive: true });
  if (process.platform === "win32") {
    fs.copyFileSync(process.execPath, path.join(directory, "docker.exe"));
  } else {
    const file = path.join(directory, "docker");
    fs.writeFileSync(file, `#!/bin/sh\nFAKE_DOCKER_EXEC_PATH="$0" exec "$FAKE_DOCKER_NODE" "${__filename}" "$@"\n`);
    fs.chmodSync(file, 0o755);
  }
  return directory;
}

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const daemonError = (message, code = 1) => ({ code, stdout: "", stderr: `Error response from daemon: ${message}\n` });

function parseRestartPolicy(value = "no") {
  const [Name, retries] = value.split(":");
  return { Name, MaximumRetryCount: Number(retries || 0) };
}

class FakeEngine {
  constructor() {
    this.containers = new Map();
    this.calls = []; // { args, execPath }
    this.events = []; // "create <id>", "start <id>", "rm <id>"
    this.executed = []; // tool calls that reached a service: { container, name, arguments }
    this.images = new Map();
    this.startDelayMs = 0; // how long a container stays "created" before it runs
    this.health = { status: "ok", service: "ready", mcp: "running" };
    this.intercept = null; // (args) => reply | undefined, before the normal handling
    this.busyPorts = new Set(); // Docker refuses these although they look free on the host
    this.refusedHosts = []; // Host headers that a service did not accept
    this.services = new Set(); // every server that is open, whatever became of its container
    this.closed = false; // set after the test, so a late start leaves no server behind
  }

  find(ref) {
    return [...this.containers.values()].find((c) => c.id === ref || c.name === ref);
  }

  async handle(args) {
    const intercepted = await this.intercept?.(args);
    if (intercepted) return intercepted;
    const [command, ...rest] = args;
    if (command === "info") return ok("29.0.0\n");
    if (command === "image") {
      const ref = rest[rest.length - 1];
      const id = this.images.get(ref) || `sha256:${crypto.createHash("sha256").update(ref).digest("hex")}`;
      return ok(args.includes("--format") ? `${id}\n` : JSON.stringify([{ Id: id }]));
    }
    if (command === "container" && rest[0] === "inspect") return this.inspect(rest[rest.length - 1]);
    if (command === "inspect") return this.inspect(rest[0]);
    if (command === "run") {
      const created = this.create(rest);
      if (created.code !== 0) return created;
      const started = await this.start(created.stdout.trim());
      return started.code === 0 ? ok(created.stdout) : { ...started, code: 125 };
    }
    if (command === "update") {
      const c = this.find(rest[rest.length - 1]);
      if (!c) return daemonError(`No such container: ${rest[rest.length - 1]}`);
      c.restartPolicy = parseRestartPolicy(rest[rest.indexOf("--restart") + 1]);
      return ok(`${c.name}\n`);
    }
    if (command === "rm") return this.remove(rest[rest.length - 1], rest.includes("-f"));
    return { code: 1, stdout: "", stderr: `fake docker: unsupported ${args.join(" ")}\n` };
  }

  inspect(ref) {
    const c = this.find(ref);
    if (!c) return { code: 1, stdout: "[]\n", stderr: `Error response from daemon: No such container: ${ref}\n` };
    const running = c.status === "running";
    // Between a crash and the restart Docker calls it running, without any port.
    const restarting = c.status === "restarting";
    return ok(JSON.stringify([{
      Id: c.id,
      Name: `/${c.name}`,
      Image: c.imageId,
      State: { Status: c.status, Running: running || restarting, FinishedAt: c.finishedAt, ExitCode: 0 },
      Config: { Image: c.image, Env: c.env, Labels: c.labels },
      HostConfig: { RestartPolicy: c.restartPolicy },
      Mounts: c.mounts.map(([Source, Destination, mode]) => ({ Type: "bind", Source, Destination, RW: mode !== "ro" })),
      NetworkSettings: { Ports: running ? { "1111/tcp": [{ HostIp: c.hostIp, HostPort: String(c.port) }] } : {} },
    }]));
  }

  create(args) {
    const values = (flag) => args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));
    const name = values("--name")[0];
    const holder = this.find(name);
    if (holder) {
      return daemonError(
        `Conflict. The container name "/${name}" is already in use by container "${holder.id}". You have to remove (or rename) that container to be able to reuse that name.`,
        125
      );
    }
    const [hostIp, port] = values("-p")[0].split(":");
    return ok(`${this.add({
      name,
      image: args[args.length - 1],
      hostIp,
      port: Number(port),
      env: values("-e"),
      restartPolicy: parseRestartPolicy(values("--restart")[0]),
      labels: Object.fromEntries(values("--label").map((label) => label.split("="))),
      // Windows sources contain a drive colon; the container path starts at ":/".
      mounts: values("-v").map((spec) => spec.match(/^(.+?):(\/[^:]*)(?::(ro))?$/).slice(1)),
    }).id}\n`);
  }

  add(container) {
    const c = {
      status: "created", finishedAt: "0001-01-01T00:00:00Z", restartPolicy: parseRestartPolicy(), env: [], mounts: [], hostIp: "127.0.0.1",
      imageId: `sha256:${crypto.createHash("sha256").update(container.image || "").digest("hex")}`, ...container,
      id: crypto.randomBytes(32).toString("hex"),
    };
    this.containers.set(c.id, c);
    this.events.push(`create ${c.id}`);
    return c;
  }

  async start(ref) {
    const c = this.find(ref);
    if (!c) return daemonError(`No such container: ${ref}`);
    await sleep(this.startDelayMs);
    if (this.closed || !this.containers.has(c.id)) return daemonError(`No such container: ${ref}`);
    try {
      if (this.busyPorts.has(c.port)) throw new Error("busy");
      c.service = await startFakeService(this, c);
    } catch {
      return daemonError(
        `failed to set up container networking: driver failed programming external connectivity on endpoint ${c.name}: Bind for ${c.hostIp}:${c.port} failed: port is already allocated`
      );
    }
    if (this.closed || !this.containers.has(c.id)) {
      await c.service.close();
      return daemonError(`No such container: ${ref}`);
    }
    c.status = "running";
    this.events.push(`start ${c.id}`);
    return ok(`${ref}\n`);
  }

  async stop(ref, status = "exited") {
    const c = this.find(ref);
    await c.service?.close();
    c.service = null;
    c.status = status;
    c.finishedAt = new Date().toISOString();
  }

  async remove(ref, force) {
    const c = this.find(ref);
    if (!c) return daemonError(`No such container: ${ref}`);
    if (c.status === "running" && !force) {
      return daemonError(`cannot remove container "${ref}": container is running: stop the container before removing or force remove`);
    }
    this.containers.delete(c.id);
    this.events.push(`rm ${c.id}`);
    await c.service?.close();
    return ok(`${ref}\n`);
  }

  count(event) {
    return this.events.filter((entry) => entry.startsWith(`${event} `)).length;
  }
}

async function startFakeService(engine, container) {
  const sessions = new Set();
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const json = (status, value, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(value === undefined ? "" : JSON.stringify(value));
      };
      // Like the service: only loopback names, against DNS rebinding.
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host)) {
        engine.refusedHosts.push(`${req.url} ${req.headers.host}`);
        return json(421, {});
      }
      if (req.url === "/health") return json(200, engine.health);
      if (req.url.startsWith("/changes")) return json(200, { epoch: container.id, seq: 0, events: [], reset: false });
      if (req.method === "GET") return json(405, {});
      const message = JSON.parse(body);
      if (message.method === "initialize") {
        const session = crypto.randomUUID();
        sessions.add(session);
        return json(200, {
          jsonrpc: "2.0", id: message.id,
          result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } },
        }, { "mcp-session-id": session });
      }
      if (!sessions.has(req.headers["mcp-session-id"])) {
        return json(404, { jsonrpc: "2.0", id: "server-error", error: { code: -32600, message: "Session not found" } });
      }
      if (message.id === undefined) return json(202);
      if (message.method === "tools/call") engine.executed.push({ container: container.id, ...message.params });
      json(200, { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: container.name }], isError: false } });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    // Never really listen on the network, whatever address was published.
    server.listen(container.port, container.hostIp === "0.0.0.0" ? "127.0.0.1" : container.hostIp, resolve);
  });
  const service = {
    close: () => new Promise((resolve) => {
      engine.services.delete(service);
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
  engine.services.add(service);
  if (engine.closed) await service.close();
  return service;
}

// The real runner process, driven over newline-delimited stdio.
function startRunner({ cwd, env }) {
  const child = spawn(process.execPath, [RUNNER_PATH], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const runner = { messages: [], stderr: "", exitCode: null };
  let buffer = "";
  let nextId = 1;
  child.stderr.on("data", (chunk) => { runner.stderr += chunk; });
  child.stdin.on("error", () => {});
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let lf = buffer.indexOf("\n"); lf !== -1; lf = buffer.indexOf("\n")) {
      runner.messages.push(JSON.parse(buffer.slice(0, lf)));
      buffer = buffer.slice(lf + 1);
    }
  });
  const exited = new Promise((resolve) => child.on("close", (code) => {
    runner.exitCode = code ?? 1;
    resolve(runner.exitCode);
  }));
  runner.exited = exited;
  runner.write = (text) => child.stdin.write(text);
  runner.send = (message) => runner.write(`${JSON.stringify(message)}\n`);
  runner.waitFor = async (predicate, ms = 45000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = runner.messages.find(predicate);
      if (found) return found;
      if (runner.exitCode !== null) throw new Error(`runner exited with ${runner.exitCode}: ${runner.stderr}`);
      if (Date.now() > deadline) throw new Error(`no reply within ${ms}ms; stderr: ${runner.stderr}`);
      await sleep(10);
    }
  };
  runner.request = (method, params = {}, ms) => {
    const id = nextId;
    nextId += 1;
    runner.send({ jsonrpc: "2.0", id, method, params });
    return runner.waitFor((message) => message.id === id, ms);
  };
  runner.call = (name, args = {}, ms) => runner.request("tools/call", { name, arguments: args }, ms);
  runner.initialize = async () => {
    const reply = await runner.request("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-docker-test", version: "1" },
    });
    runner.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return reply;
  };
  runner.close = async () => {
    child.stdin.end();
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      // "close" also waits for whoever inherited the pipes; do not.
      for (const stream of child.stdio) stream.destroy();
    }, 5000);
    await exited;
    clearTimeout(timer);
  };
  return runner;
}

async function freePort() {
  const server = net.createServer();
  for (;;) {
    // The runner only accepts ports 1111-9999.
    const port = 4000 + crypto.randomInt(5900);
    const free = await new Promise((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    });
    server.removeAllListeners("error");
    if (free) return port;
  }
}

let sharedBin = null; // copying node.exe is slow; every test uses the same one

// Runs `test` with an engine, a scratch repository and a runner factory, then
// stops every runner and fake container it created.
async function withFakeDocker(test) {
  const base = fs.realpathSync.native(os.tmpdir());
  if (!sharedBin) {
    const directory = fs.mkdtempSync(path.join(base, "wiki-kit-fake-docker-"));
    sharedBin = installExecutable(directory);
    process.once("exit", () => {
      try {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch { /* a leftover scratch directory must not fail the run */ }
    });
  }
  const engine = new FakeEngine();
  const runners = [];
  let repository = null;
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", async () => {
      const call = JSON.parse(body);
      engine.calls.push(call);
      const reply = await engine.handle(call.args).catch((error) => ({ code: 1, stderr: `fake docker: ${error.stack}\n` }));
      if (!reply.hang) res.end(JSON.stringify({ stdout: "", stderr: "", ...reply }));
    });
  });
  try {
    repository = fs.mkdtempSync(path.join(base, "wiki-kit-fake-repo-"));
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const env = await fakeEnvironment(server.address().port);
    const start = (extraEnv = {}, cwd = repository) => {
      const runner = startRunner({ cwd, env: { ...env, ...extraEnv } });
      runners.push(runner);
      return runner;
    };
    await test({ engine, repository, start, env, bin: sharedBin });
  } finally {
    // Every step runs even when another one fails: one open server or child would
    // keep the whole test process alive.
    engine.closed = true;
    await Promise.allSettled(runners.map((runner) => runner.close()));
    server.close();
    server.closeAllConnections();
    await Promise.allSettled([...engine.services].map((service) => service.close()));
    try {
      if (repository) fs.rmSync(repository, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      console.error(`fake docker: could not remove ${repository}: ${error.message}`);
    }
  }
}

async function fakeEnvironment(enginePort) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(KB_|DOCKER_|NoDefaultCurrentDirectory|HF_CACHE)/i.test(name)));
  for (const name of Object.keys(env)) if (/^path$/i.test(name)) delete env[name];
  Object.assign(env, {
    // Fail closed: nothing but the fake is on PATH, and a real docker CLI would
    // find no daemon and no volume that a real wiki uses.
    PATH: sharedBin,
    DOCKER_HOST: process.platform === "win32"
      ? "npipe:////./pipe/wiki-kit-docker-unavailable"
      : "unix:///tmp/wiki-kit-docker-unavailable.sock",
    HF_CACHE_VOLUME: "wiki-kit-verify-hf-cache",
    NODE_OPTIONS: process.platform === "win32" ? `--require "${__filename.replace(/\\/g, "/")}"` : "",
    FAKE_DOCKER_NODE: process.execPath,
    FAKE_DOCKER_URL: `http://127.0.0.1:${enginePort}/`,
    KB_CONTAINER_NAME: "fake-wiki",
    KB_PORT: String(await freePort()),
    // No runner under test asks npm for a newer version.
    KB_UPDATE_CHECK: "0",
  });
  return env;
}

module.exports = { FakeEngine, freePort, installExecutable, sleep, startFakeService, withFakeDocker };
