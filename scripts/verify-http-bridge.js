#!/usr/bin/env node
"use strict";

// Docker-free regression tests for the stdio MCP bridge and the container lifecycle.
// Run: node scripts/verify-http-bridge.js [part of a test name]
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const { performance } = require("node:perf_hooks");
const {
  createMcpMessageHandler,
} = require("../runtime/run-wiki-manager.mcp.js");

const initialize = {
  jsonrpc: "2.0", id: "client-initialize", method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "http-bridge-test", version: "1" } },
};
const rpc = (id, method = "tools/list") => ({ jsonrpc: "2.0", id, method });
const reply = (res, request, result = { ok: true }) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
};
const expire = (res) => {
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: "server-error", error: { code: -32000, message: "Session not found" } }));
};
function initialized(res, request, session, version = "2025-06-18") {
  res.setHeader("mcp-session-id", session);
  reply(res, request, { protocolVersion: version, capabilities: {}, serverInfo: { name: "mock", version: "1" } });
}
async function bounded(promise, ms = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Test operation exceeded ${ms}ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
async function eventually(predicate, ms = 15000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
async function withBridge(responder, test, options = {}) {
  const requests = [];
  const output = [];
  const failures = [];
  const timers = new Set();
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      try {
        const message = JSON.parse(body);
        const record = { message, headers: req.headers, raw: body };
        requests.push(record);
        responder(record, res, { timers, requests });
      } catch (error) {
        failures.push(error);
        res.destroy();
      }
    });
    req.on("error", () => {});
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const handler = createMcpMessageHandler(
    `http://127.0.0.1:${server.address().port}/mcp/`,
    text => output.push(JSON.parse(text)),
    { timeoutMs: 500, ...options },
  );
  const send = message => bounded(handler(JSON.stringify(message)));
  try {
    await test({ send, output, requests });
    assert.deepEqual(failures, [], "mock server assertions must pass");
  } finally {
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    for (const socket of sockets) socket.destroy();
    await bounded(closed);
  }
}
function assertError(output, id) {
  assert.equal(output.length, 1, "exactly one correlated response");
  assert.equal(output[0].id, id);
  assert.equal(output[0].jsonrpc, "2.0");
  assert.equal(output[0].error?.code, -32000);
  assert.equal(typeof output[0].error.message, "string");
  assert.ok(output[0].error.message.length > 0);
}
const tests = [];
const test = (name, run) => tests.push({ name, run });

test("initialize cache, negotiated version, repeated private renewal, ID zero", async () => {
  let generation = 0;
  const attempts = new Map();
  await withBridge(({ message, headers }, res) => {
    if (message.method === "initialize") {
      assert.equal(headers["mcp-session-id"], undefined, "initialize must not send stale session");
      assert.deepEqual(message, initialize, "renewal reuses original client initialization");
      generation += 1;
      initialized(res, message, `session-${generation}`, `negotiated-${generation}`);
    } else if (message.method === "notifications/initialized") {
      assert.equal(headers["mcp-session-id"], `session-${generation}`);
      assert.equal(headers["mcp-protocol-version"], `negotiated-${generation}`);
      res.writeHead(202); res.end();
    } else {
      assert.equal(headers["mcp-session-id"], `session-${generation}`);
      assert.equal(headers["mcp-protocol-version"], `negotiated-${generation}`);
      const count = (attempts.get(message.id) || 0) + 1;
      attempts.set(message.id, count);
      if (count === 1) expire(res);
      else reply(res, message, { generation });
    }
  }, async ({ send, output, requests }) => {
    await send(initialize);
    assert.equal(output.length, 1);
    assert.equal(output[0].result.protocolVersion, "negotiated-1");
    output.length = 0;
    for (const id of [0, "second-expiration"]) {
      const original = { ...rpc(id, "tools/call"), params: { name: "wiki_write", arguments: { text: "exact original" } } };
      const start = requests.length;
      await send(original);
      assert.deepEqual(output, [{ jsonrpc: "2.0", id, result: { generation } }]);
      const exchange = requests.slice(start);
      assert.deepEqual(exchange.map(item => item.message.method), ["tools/call", "initialize", "notifications/initialized", "tools/call"]);
      assert.equal(exchange[0].raw, exchange[3].raw, "retry original exactly once and unchanged");
      output.length = 0;
    }
    assert.equal(generation, 3);
    assert.deepEqual([...attempts.values()], [2, 2]);
  });
});

for (const failure of ["renewal-http", "renewal-rpc", "second-404"]) {
  test(`${failure}: correlated error, bounded replay, next call succeeds`, async () => {
    let initializations = 0;
    let badAttempts = 0;
    await withBridge(({ message, headers }, res) => {
      if (message.method === "initialize") {
        assert.equal(headers["mcp-session-id"], undefined);
        initializations += 1;
        if (initializations === 2 && failure === "renewal-http") {
          res.writeHead(500); res.end("renewal unavailable");
        } else if (initializations === 2 && failure === "renewal-rpc") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "no renewal" } }));
        } else initialized(res, message, `s-${initializations}`);
      } else if (message.method === "notifications/initialized") {
        res.writeHead(202); res.end();
      } else if (message.id === "expired") {
        badAttempts += 1; expire(res);
      } else {
        assert.equal(initializations, 3, "next request privately reinitializes after failed renewal or second 404");
        assert.equal(headers["mcp-session-id"], "s-3");
        assert.equal(headers["mcp-protocol-version"], "2025-06-18");
        reply(res, message);
      }
    }, async ({ send, output }) => {
      await send(initialize); output.length = 0;
      await send(rpc("expired"));
      assertError(output, "expired");
      assert.equal(initializations, 2, "no recursive renewal loop");
      assert.equal(badAttempts, failure === "second-404" ? 2 : 1);
      output.length = 0;
      await send(rpc("healthy"));
      assert.deepEqual(output, [{ jsonrpc: "2.0", id: "healthy", result: { ok: true } }]);
    });
  });
}

for (const failure of ["http500", "mismatched-id", "invalid-json"]) {
  test(`${failure}: correlated error and next call succeeds`, async () => {
    await withBridge(({ message }, res) => {
      if (message.id === "bad") {
        res.writeHead(failure === "http500" ? 500 : 200, { "content-type": "application/json" });
        res.end(failure === "invalid-json" ? "{not JSON" : JSON.stringify({ jsonrpc: "2.0", id: "server-error", result: { wrong: true } }));
      } else reply(res, message);
    }, async ({ send, output, requests }) => {
      await send(rpc("bad"));
      assertError(output, "bad");
      output.length = 0;
      await send(rpc("next"));
      assert.deepEqual(output, [{ jsonrpc: "2.0", id: "next", result: { ok: true } }]);
      assert.equal(requests.length, 2, "HTTP and payload failures must not replay requests");
    });
  });
}

test("ambiguous mutation connection failure is never replayed", async () => {
  await withBridge(({ message }, res) => {
    if (message.method === "initialize") initialized(res, message, "mutation-session");
    else if (message.id === "mutation") res.socket.destroy();
    else reply(res, message);
  }, async ({ send, output, requests }) => {
    await send(initialize); output.length = 0;
    await send({ ...rpc("mutation", "tools/call"), params: { name: "wiki_write", arguments: { text: "do not duplicate" } } });
    assertError(output, "mutation");
    assert.equal(requests.filter(item => item.message.id === "mutation").length, 1);
    assert.equal(requests.filter(item => item.message.method === "initialize").length, 1);
    output.length = 0;
    await send(rpc("after-mutation"));
    assert.equal(output[0].result.ok, true);
  });
});

for (const failure of ["sse-keepalive", "response-abort"]) {
  test(`${failure}: queued next request recovers`, async () => {
    let responseClosed = false;
    await withBridge(({ message }, res, { timers }) => {
      if (message.id !== "stalled") return reply(res, message);
      res.on("close", () => { responseClosed = true; });
      if (failure === "sse-keepalive") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": first keepalive\n\n");
        const timer = setInterval(() => res.write(": keepalive\n\n"), 10);
        timers.add(timer);
        res.on("close", () => { clearInterval(timer); timers.delete(timer); });
      } else {
        res.writeHead(200, { "content-type": "application/json", "content-length": "2000" });
        res.write('{"jsonrpc":"2.0",');
        const timer = setTimeout(() => res.destroy(), 20);
        timers.add(timer);
      }
    }, async ({ send, output, requests }) => {
      const start = performance.now();
      // Mirrors the serialized Promise chain in startHttpBridge, including a
      // second request queued before the stalled first response completes.
      let queue = Promise.resolve();
      queue = queue.then(() => send(rpc("stalled", "tools/call")));
      queue = queue.then(() => send(rpc("queued-next")));
      await bounded(queue);
      const elapsed = performance.now() - start;
      assert.equal(output.length, 2);
      assertError([output[0]], "stalled");
      assert.deepEqual(output[1], { jsonrpc: "2.0", id: "queued-next", result: { ok: true } });
      assert.deepEqual(requests.map(item => item.message.id), ["stalled", "queued-next"]);
      assert.ok(elapsed < 1500, `unfinished response must be bounded, took ${elapsed}ms`);
      if (failure === "sse-keepalive") {
        assert.ok(elapsed >= 60, `absolute timeout fired too early: ${elapsed}ms`);
        assert.match(output[0].error.message, /timeout/i);
      }
      assert.equal(responseClosed, true, "failed response connection must close");
    }, { timeoutMs: 100 });
  });
}

test("SSE batch preserves server requests and notifications, filters unrelated replies", async () => {
  const serverRequest = { jsonrpc: "2.0", id: "server-question", method: "sampling/createMessage", params: {} };
  const notification = { jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "hello" } };
  const unrelated = { jsonrpc: "2.0", id: "wrong-id", result: { wrong: true } };
  const correlated = { jsonrpc: "2.0", id: "batch", result: { ok: true } };
  await withBridge((_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([serverRequest, notification, unrelated, correlated].map(message => `data: ${JSON.stringify(message)}\n\n`).join(""));
  }, async ({ send, output }) => {
    await send(rpc("batch"));
    assert.deepEqual(output, [serverRequest, notification, correlated]);
  });
});

test("deferred renewal suppresses duplicate initialized notification", async () => {
  let initializations = 0;
  let notifications = 0;
  await withBridge(({ message }, res) => {
    if (message.method === "initialize") {
      initializations += 1;
      if (initializations === 2) { res.writeHead(500); res.end("transient renewal failure"); }
      else initialized(res, message, `s-${initializations}`);
    } else if (message.method === "notifications/initialized") {
      notifications += 1;
      res.writeHead(202); res.end();
    } else expire(res);
  }, async ({ send, output }) => {
    await send(initialize); output.length = 0;
    await send(rpc("expired"));
    assertError(output, "expired"); output.length = 0;
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.deepEqual(output, []);
    assert.equal(initializations, 3);
    assert.equal(notifications, 1, "private renewal already delivered initialized");
  });
});

test("expired initialized notification renews once without duplicate or output", async () => {
  let initializations = 0;
  let notifications = 0;
  await withBridge(({ message }, res) => {
    if (message.method === "initialize") initialized(res, message, `s-${++initializations}`);
    else if (message.method === "notifications/initialized") {
      notifications += 1;
      if (notifications === 1) expire(res);
      else { res.writeHead(202); res.end(); }
    } else reply(res, message);
  }, async ({ send, output }) => {
    await send(initialize); output.length = 0;
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.deepEqual(output, []);
    assert.equal(initializations, 2);
    assert.equal(notifications, 2);
    await send(rpc("after-notification"));
    assert.equal(output[0].result.ok, true);
  });
});

// --- Lazy initialization: static manifest answers, queued calls, deadline, retry ---
const manifestModule = require("../runtime/wiki-manager-manifest.js");
const { createWarmingHandler } = require("../runtime/run-wiki-manager.mcp.js");

// `respond(message, res)` returning true replaces the default answer of the service.
async function withWarming(test, { warmupTimeoutMs = 2000, timeoutMs = 500, respond, health = () => "ok", ...handlerOptions } = {}) {
  const requests = [];
  const output = [];
  const changeQueue = []; // responses for GET /changes; an empty queue answers "nothing new"
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.method === "GET" && req.url.startsWith("/changes")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(changeQueue.shift() || { epoch: "epoch-1", seq: 0, events: [], reset: false }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: health(), service: "ready", mcp: "running" }));
        return;
      }
      const message = JSON.parse(body);
      requests.push(message);
      if (respond?.(message, res)) return;
      if (message.method === "initialize") initialized(res, message, "warm-session");
      else if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); }
      else reply(res, message, { served: message.method, id: message.id });
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp/`;
  const gate = { calls: 0, resolve: null, reject: null };
  const warmUp = () => {
    gate.calls += 1;
    return new Promise((resolve, reject) => {
      gate.resolve = () => resolve(url);
      gate.reject = error => reject(error);
    });
  };
  const handler = createWarmingHandler(warmUp, text => output.push(JSON.parse(text)), {
    warmupTimeoutMs, bridgeOptions: { timeoutMs }, changePollMs: 10, ...handlerOptions,
  });
  const until = eventually;
  try {
    await test({ handler, output, requests, gate, until, changeQueue, send: message => handler.handle(JSON.stringify(message)) });
  } finally {
    handler.idle(); // stops the change poller, as stdin end does
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
const toolCall = (id, name = "wiki_tree", args = {}) => ({ ...rpc(id, "tools/call"), params: { name, arguments: args } });

// --- Update notice: the first instructions and one tool result name the newer version ---
// Answers every tool call with one text block; `results` holds the replies for named calls.
const toolResults = (results = {}) => (message, res) => {
  if (message.method !== "tools/call") return false;
  const body = results[message.id] ?? { result: { content: [{ type: "text", text: '{"a":1}' }] } };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }));
  return true;
};
const textBlock = text => ({ type: "text", text });
async function attach({ handler, send, gate, until, output }) {
  handler.begin();
  await send(initialize);
  gate.resolve();
  await until(() => handler.getPhase() === "ready");
  output.length = 0;
}
// Sends the calls one after another and returns their replies.
async function call({ send, until, output }, ...messages) {
  output.length = 0;
  for (const message of messages) await send(message);
  await until(() => output.length === messages.length);
  return [...output];
}

test("update notice: leads the instructions", async () => {
  for (const [options, expected] of [
    [{ updateNotice: "N" }, `N\n\n${manifestModule.INSTRUCTIONS}`],
    [{}, manifestModule.INSTRUCTIONS],
  ]) {
    await withWarming(async ({ handler, output, send }) => {
      handler.begin();
      await send(initialize);
      assert.equal(output[0].result.instructions, expected);
    }, options);
  }
});

test("update notice: ends the first successful tool result only", async () => {
  await withWarming(async bridge => {
    await attach(bridge);
    const [first, second] = await call(bridge, toolCall("first"), toolCall("second"));
    assert.deepEqual(first.result.content, [textBlock('{"a":1}'), textBlock("N")]);
    assert.deepEqual(second.result.content, [textBlock('{"a":1}')]);
  }, { updateNotice: "N", respond: toolResults() });
});

test("update notice: skips errors", async () => {
  const failed = { content: [textBlock("no such note")], isError: true };
  const respond = toolResults({ tool: { result: failed }, protocol: { error: { code: -32602, message: "bad" } } });
  await withWarming(async bridge => {
    await attach(bridge);
    const [tool, protocol, next] = await call(bridge, toolCall("tool"), toolCall("protocol"), toolCall("next"));
    assert.deepEqual(tool.result, failed);
    assert.equal(protocol.error.message, "bad");
    assert.deepEqual(next.result.content, [textBlock('{"a":1}'), textBlock("N")]);
  }, { updateNotice: "N", respond });
});

test("update notice: a cancelled call does not use it up", async () => {
  let held;
  const respond = (message, res) => {
    if (message.method === "notifications/cancelled") {
      held(); // the answer to the cancelled call arrives after all
      res.writeHead(202);
      res.end();
      return true;
    }
    if (message.id !== "slow") return toolResults()(message, res);
    held = () => toolResults()(message, res);
    return true;
  };
  await withWarming(async bridge => {
    const { send, requests, until, output } = bridge;
    await attach(bridge);
    const slow = send(toolCall("slow"));
    await until(() => requests.some(request => request.id === "slow"));
    await send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "slow" } });
    await slow;
    await bridge.handler.idle();
    assert.deepEqual(output, []);
    const [next] = await call(bridge, toolCall("next"));
    assert.deepEqual(next.result.content, [textBlock('{"a":1}'), textBlock("N")]);
  }, { updateNotice: "N", respond });
});

test("update notice: other replies are untouched", async () => {
  const replies = async options => {
    let collected;
    // A list or a resource with a `content` array of its own is still not a tool result.
    const respond = (message, res) => {
      if (!["tools/list", "resources/read"].includes(message.method)) return false;
      reply(res, message, { content: [textBlock(message.method)] });
      return true;
    };
    await withWarming(async bridge => {
      await attach(bridge);
      collected = await call(bridge, rpc("list", "tools/list"), rpc("read", "resources/read"));
    }, { respond, ...options });
    return collected;
  };
  assert.deepEqual(await replies({ updateNotice: "N" }), await replies({}));
});

test("update notice: a service that was attached first keeps its own initialize reply beside it", async () => {
  for (const [updateNotice, instructions] of [["N", "N\n\nS"], [undefined, "S"]]) {
    const own = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, instructions: "S" };
    const respond = (message, res) => {
      if (message.method !== "initialize") return toolResults()(message, res);
      reply(res, message, own);
      return true;
    };
    await withWarming(async bridge => {
      const { handler, send, gate, until, output } = bridge;
      handler.begin();
      await until(() => gate.resolve);
      gate.resolve();
      await until(() => handler.getPhase() === "ready");
      await send(initialize);
      await until(() => output.length === 1);
      assert.deepEqual(output[0].result, { ...own, instructions }, "no capability of the bridge is added");
      const [first] = await call(bridge, toolCall("first"));
      assert.deepEqual(first.result.content, [textBlock('{"a":1}'), ...(updateNotice ? [textBlock("N")] : [])]);
    }, { updateNotice, passThrough: true, respond });
  }
});

test("update notice: every forwarded handshake carries it", async () => {
  for (const [instructions, updateNotice, expected] of [
    [undefined, "N", "N"],
    ["S", "N", "N\n\nS"],
    ["S", undefined, "S"],
  ]) {
    const respond = (message, res) => {
      if (message.method !== "initialize") return false;
      reply(res, message, { protocolVersion: "2025-03-26", capabilities: {}, instructions });
      return true;
    };
    await withWarming(async ({ handler, send, gate, until, output }) => {
      handler.begin(); // the container is already running when the client arrives
      await until(() => gate.resolve);
      gate.resolve();
      await until(() => handler.getPhase() === "ready");
      await send(initialize);
      await send({ ...initialize, id: "second-initialize" });
      await until(() => output.length === 2);
      assert.deepEqual(output.map(message => message.result.instructions), [expected, expected]);
    }, { updateNotice, respond });
  }
});

test("update notice: once per session", async () => {
  await withWarming(async bridge => {
    await attach(bridge);
    await call(bridge, toolCall("first"));
    await call(bridge, { ...initialize, id: "again" });
    const [first, second] = await call(bridge, toolCall("third"), toolCall("fourth"));
    assert.deepEqual(first.result.content, [textBlock('{"a":1}'), textBlock("N")]);
    assert.deepEqual(second.result.content, [textBlock('{"a":1}')]);
  }, { updateNotice: "N", respond: toolResults() });
});

// Starts the runner as a process. Its fetch leads to a local server that never
// answers, and every request it makes is recorded: npm is never contacted.
async function withRunner(test, { checkedAt = Date.now(), env = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-kit-runner-notice-"));
  const registry = http.createServer(() => {});
  await new Promise(resolve => registry.listen(0, "127.0.0.1", resolve));
  const requests = path.join(directory, "requests.log");
  const preload = path.join(directory, "preload.js");
  fs.writeFileSync(preload, `const fs = require("fs");
const real = globalThis.fetch;
globalThis.fetch = (url, options) => {
  fs.appendFileSync(${JSON.stringify(requests)}, url + "\\n");
  return real("http://127.0.0.1:${registry.address().port}/", options);
};
`);
  fs.writeFileSync(path.join(directory, "release.json"), JSON.stringify({ checkedAt, version: "999.0.0", publishedAt: 0 }));
  const inherited = Object.entries(process.env).filter(([name]) => !/^(KB_|WIKI_KIT_|CI$)/i.test(name));
  const child = require("node:child_process").spawn(process.execPath, ["--require", preload, require.resolve("../runtime/run-wiki-manager.mcp.js")], {
    env: {
      ...Object.fromEntries(inherited),
      DOCKER_HOST: "tcp://127.0.0.1:1",
      KB_DOCKER_DAEMON_TIMEOUT_MS: "1",
      KB_STATE_DIR: directory,
      KB_WORKSPACE_ROOT: directory,
      ...env,
    },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  const closed = new Promise(resolve => child.on("close", resolve));
  const limit = setTimeout(() => child.kill("SIGKILL"), 20000);
  const asked = () => fs.existsSync(requests) ? fs.readFileSync(requests, "utf8").trim().split("\n") : [];
  try {
    await test({
      asked,
      closed,
      child,
      registry,
      initialize: async () => {
        child.stdin.write(`${JSON.stringify(initialize)}\n`);
        await eventually(() => stdout.includes("\n"), 10000);
        return JSON.parse(stdout.split("\n")[0]).result;
      },
    });
  } finally {
    clearTimeout(limit);
    child.kill("SIGKILL");
    await closed;
    registry.closeAllConnections();
    await new Promise(resolve => registry.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

test("update notice: runner: announces a known version without network", async () => {
  const { COMPATIBILITY } = require("../runtime/wiki-manager-contract.js");
  const { updateNotice } = require("../runtime/update-check.js");
  const notice = updateNotice({ currentVersion: COMPATIBILITY.wikiKitVersion, version: "999.0.0" });
  for (const [env, expected] of [
    [{}, `${notice}\n\n${manifestModule.INSTRUCTIONS}`],
    [{ KB_UPDATE_CHECK: "0" }, manifestModule.INSTRUCTIONS],
  ]) {
    await withRunner(async runner => {
      assert.equal((await runner.initialize()).instructions, expected);
      assert.deepEqual(runner.asked(), []);
    }, { env });
  }
});

test("update notice: runner: a pending request delays neither the reply nor the exit", async () => {
  await withRunner(async ({ initialize, asked, child, closed, registry }) => {
    const pending = new Promise(resolve => registry.once("request", resolve));
    await initialize();
    await bounded(pending, 10000);
    assert.deepEqual(asked(), ["https://registry.npmjs.org/@ihorleleka%2Fwiki-kit"]);
    const started = Date.now();
    child.stdin.end();
    assert.equal(await closed, 0);
    assert.ok(Date.now() - started < 4000, "the exit waited for the request");
  }, { checkedAt: 0 });
});

test("update notice: runner: switched off, attach-only and lifecycle runs ask nothing", async () => {
  for (const env of [{ KB_UPDATE_CHECK: "0" }, { CI: "1" }, { KB_ATTACH_ONLY: "1" }, { KB_LIFECYCLE_COMMAND: "stop" }]) {
    await withRunner(async ({ asked, child, closed }) => {
      child.stdin.end();
      await closed;
      assert.deepEqual(asked(), [], JSON.stringify(env));
    }, { checkedAt: 0, env });
  }
});

test("lazy init: initialize, ping and tools/list answer before the container is ready", async () => {
  await withWarming(async ({ handler, output, requests, send, gate }) => {
    handler.begin();
    await send(initialize);
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await send(rpc("ping-1", "ping"));
    await send(rpc("tools", "tools/list"));
    assert.equal(gate.calls, 1, "warm-up started exactly once");
    assert.equal(requests.length, 0, "nothing reached the service yet");
    assert.equal(output[0].id, "client-initialize");
    assert.equal(output[0].result.serverInfo.name, manifestModule.SERVER_INFO.name);
    assert.ok(output[0].result.capabilities.tools);
    assert.equal(output[0].result.protocolVersion, "2025-03-26");
    assert.deepEqual(output[1], { jsonrpc: "2.0", id: "ping-1", result: {} });
    assert.deepEqual(output[2].result.tools.map(t => t.name), manifestModule.TOOLS.map(t => t.name));
    assert.ok(output[2].result.tools.every(t => t.inputSchema?.type === "object"));
  });
});

test("lazy init: resources are advertised and templates listed before ready; resources/list waits for the service", async () => {
  await withWarming(async ({ handler, output, requests, send, gate, until }) => {
    handler.begin();
    await send(initialize);
    await send(rpc("templates", "resources/templates/list"));
    assert.ok(output[0].result.capabilities.resources, "resources capability advertised from the first initialize");
    assert.deepEqual(output[1].result.resourceTemplates, manifestModule.RESOURCE_TEMPLATES);
    assert.equal(requests.length, 0, "templates come from the manifest");
    output.length = 0;
    await send(rpc("list", "resources/list"));
    assert.equal(output.length, 0, "resources/list is not answered with an incomplete static list");
    gate.resolve();
    await until(() => output.length === 1);
    assert.deepEqual(output[0], { jsonrpc: "2.0", id: "list", result: { served: "resources/list", id: "list" } });
  });
});

test("subscribe: advertised from the first initialize", async () => {
  await withWarming(async ({ handler, output, send }) => {
    handler.begin();
    await send(initialize);
    assert.deepEqual(output[0].result.capabilities.resources, manifestModule.RESOURCE_CAPABILITIES);
    assert.deepEqual(output[0].result.capabilities.resources, { listChanged: true, subscribe: true });
  });
});

test("subscribe: answered by the bridge before ready and never forwarded", async () => {
  await withWarming(async ({ handler, output, requests, send, gate, until }) => {
    handler.begin();
    const uri = "wiki://notes/a.md";
    await send({ ...rpc("sub", "resources/subscribe"), params: { uri } });
    assert.deepEqual(output[0], { jsonrpc: "2.0", id: "sub", result: {} });
    assert.deepEqual([...handler.subscriptions], [uri]);
    await send({ ...rpc("unsub", "resources/unsubscribe"), params: { uri } });
    assert.deepEqual(output[1], { jsonrpc: "2.0", id: "unsub", result: {} });
    assert.equal(handler.subscriptions.size, 0);
    gate.resolve();
    await until(() => handler.getPhase() === "ready");
    await handler.idle();
    assert.equal(requests.length, 0, "subscriptions never reach the service");
  });
});

test("subscribe: missing uri is invalid params", async () => {
  await withWarming(async ({ handler, output, send }) => {
    handler.begin();
    await send({ ...rpc("bad", "resources/subscribe"), params: {} });
    assert.equal(output[0].id, "bad");
    assert.equal(output[0].error.code, -32602);
    assert.equal(handler.subscriptions.size, 0);
  });
});

test("re-initialize after ready keeps the bridge's resource capabilities", async () => {
  await withWarming(async ({ handler, output, requests, send, gate, until }) => {
    handler.begin();
    await send(initialize);
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(handler.clientReady(), true);
    gate.resolve();
    await until(() => handler.getPhase() === "ready");
    await send({ ...rpc("sub", "resources/subscribe"), params: { uri: "wiki://notes/a.md" } });
    output.length = 0;
    requests.length = 0;
    await send({ ...initialize, id: "second-initialize" });
    await until(() => output.length === 1);
    assert.equal(requests.filter(r => r.method === "initialize").length, 1, "still forwarded");
    assert.equal(output[0].id, "second-initialize");
    assert.deepEqual(output[0].result.capabilities.resources, manifestModule.RESOURCE_CAPABILITIES);
    assert.equal(handler.subscriptions.size, 0, "a new initialize clears subscriptions");
    assert.equal(handler.clientReady(), false);
  });
});

test("lazy init: server/discover is refused at once so modern clients fall back to initialize", async () => {
  await withWarming(async ({ handler, output, requests, send }) => {
    handler.begin();
    await send(rpc("discover", "server/discover"));
    assert.equal(output[0].id, "discover");
    assert.equal(output[0].error.code, -32601);
    assert.equal(requests.length, 0);
  });
});

test("lazy init: a tool call queues until ready, then replays the handshake once", async () => {
  await withWarming(async ({ handler, output, requests, send, gate, until }) => {
    handler.begin();
    await send(initialize);
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    output.length = 0;
    const pending = send(toolCall("queued"));
    await pending;
    assert.equal(output.length, 0, "no answer while warming");
    gate.resolve();
    await until(() => output.length === 1);
    assert.deepEqual(output, [{ jsonrpc: "2.0", id: "queued", result: { served: "tools/call", id: "queued" } }]);
    assert.deepEqual(requests.map(r => r.method), ["initialize", "notifications/initialized", "tools/call"]);
    assert.equal(requests.filter(r => r.method === "initialize").length, 1);
    await send(toolCall("direct"));
    await until(() => output.length === 2);
    assert.equal(output[1].id, "direct");
    assert.equal(handler.getPhase(), "ready");
  });
});

test("lazy init: past the deadline a call gets a clear warming-up error and a later call succeeds", async () => {
  await withWarming(async ({ handler, output, send, gate, until }) => {
    handler.begin();
    await send(initialize);
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    output.length = 0;
    await send(toolCall("slow"));
    await until(() => output.length === 1);
    assert.equal(output[0].id, "slow");
    assert.equal(output[0].result.isError, true, "tool errors are reported as tool results");
    const text = output[0].result.content[0].text;
    assert.match(text, /warming up/);
    gate.resolve();
    await until(() => handler.getPhase() === "ready");
    output.length = 0;
    await send(toolCall("after"));
    await until(() => output.length === 1);
    assert.equal(output[0].result.served, "tools/call");
  }, { warmupTimeoutMs: 80 });
});

test("lazy init: a failed warm-up reports recovery guidance and the next call retries", async () => {
  await withWarming(async ({ handler, output, send, gate, until }) => {
    handler.begin();
    await send(initialize);
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    output.length = 0;
    await send(toolCall("first"));
    gate.reject(new Error("Docker Desktop's Linux engine is unavailable."));
    await until(() => output.length === 1);
    const text = output[0].result.content[0].text;
    assert.match(text, /could not start: Docker Desktop's Linux engine is unavailable/);
    output.length = 0;
    await send(toolCall("retry"));
    await until(() => gate.calls === 2);
    assert.equal(gate.calls, 2, "the next call starts a fresh warm-up");
    gate.resolve();
    await until(() => output.length === 1);
    assert.equal(output[0].id, "retry");
    assert.equal(output[0].result.served, "tools/call");
  });
});

test("lazy init: a service that rejects the replayed initialize counts as a failed warm-up", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const message = JSON.parse(body || "{}"); // a health check has no body
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "nope" } }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const output = [];
  const handler = createWarmingHandler(
    async () => `http://127.0.0.1:${server.address().port}/mcp/`,
    text => output.push(JSON.parse(text)),
    { warmupTimeoutMs: 1000, bridgeOptions: { timeoutMs: 500 } },
  );
  try {
    await handler.handle(JSON.stringify(initialize));
    await handler.handle(JSON.stringify(toolCall("x")));
    await handler.idle();
    const last = output[output.length - 1];
    assert.equal(last.id, "x");
    assert.match(last.result.content[0].text, /service rejected initialize/);
    assert.equal(handler.getPhase(), "failed");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

// Attaches the handler and clears what the handshake produced.
async function ready({ handler, output, requests, send, gate, until }) {
  handler.begin();
  await send(initialize);
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await until(() => gate.resolve);
  gate.resolve();
  await until(() => handler.getPhase() === "ready");
  output.length = 0;
  requests.length = 0;
}
const cancel = requestId => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "user" } });
const methods = requests => requests.map(r => r.method);

// --- Connection loss: what is resent, what is only reported ---
test("connection lost during a write: not resent, says it may have been applied, next call re-attaches", async () => {
  await withWarming(async context => {
    const { handler, output, requests, send, gate, until } = context;
    await ready(context);
    await send(toolCall("write", "wiki_write"));
    await until(() => output.length === 1);
    assertError(output, "write");
    assert.match(output[0].error.message, /may still have been applied/);
    assert.equal(requests.filter(r => r.id === "write").length, 1, "never sent twice");
    output.length = 0;
    await send(toolCall("next"));
    await until(() => gate.calls === 2);
    gate.resolve();
    await until(() => output.length === 1);
    assert.equal(output[0].result.id, "next");
    assert.equal(handler.getPhase(), "ready");
  }, { respond: (message, res) => message.id === "write" && res.socket.destroy() });
});

test("connection lost during a read: re-attached and sent again, once", async () => {
  let attempts = 0;
  await withWarming(async context => {
    const { output, send, gate, until } = context;
    await ready(context);
    await send(toolCall("read", "wiki_read"));
    await until(() => gate.calls === 2);
    gate.resolve();
    await until(() => output.length === 1);
    assertError(output, "read");
    assert.equal(attempts, 2, "one repeat, not a loop");
    assert.doesNotMatch(output[0].error.message, /applied/);
  }, { respond: (message, res) => { if (message.id !== "read") return false; attempts += 1; res.socket.destroy(); return true; } });
});

// Stopping, the service ends open streams properly: a 200 without the answer.
const endWithoutAnswer = res => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(": ping\n\n");
  return true;
};

test("a response that ends without the answer: a write may have been applied, a read is sent again", async () => {
  let reads = 0;
  await withWarming(async context => {
    const { output, requests, send, gate, until } = context;
    await ready(context);
    await send(toolCall("write", "wiki_edit"));
    await until(() => output.length === 1);
    assert.match(output[0].error.message, /may still have been applied/);
    assert.equal(requests.filter(r => r.id === "write").length, 1, "never sent twice");
    output.length = 0;
    await send(toolCall("read", "wiki_read"));
    for (const call of [2, 3]) {
      await until(() => gate.calls === call);
      gate.resolve();
    }
    await until(() => output.length === 1);
    assert.equal(output[0].result.id, "read");
    assert.equal(reads, 2);
  }, {
    respond: (message, res) => {
      if (message.id === "write") return endWithoutAnswer(res);
      return message.id === "read" && (reads += 1) === 1 && endWithoutAnswer(res);
    },
  });
});

test("a client's own reply is passed on and never answered", async () => {
  await withWarming(async context => {
    const { output, requests, send, until } = context;
    await ready(context);
    await send({ jsonrpc: "2.0", id: 7, result: {} });
    await send(toolCall("next"));
    await until(() => output.length === 1);
    assert.equal(output[0].id, "next");
    assert.equal(requests.filter(r => r.id === 7).length, 1);
  }, { respond: (message, res) => { if (message.id !== 7) return false; res.writeHead(202); res.end(); return true; } });
});

test("a re-attach that fails reports why and how to recover", async () => {
  await withWarming(async context => {
    const { output, send, gate, until } = context;
    await ready(context);
    await send(toolCall("read", "wiki_read"));
    await until(() => gate.calls === 2);
    gate.reject(new Error("Docker went away"));
    await until(() => output.length === 1);
    assert.match(output[0].result.content[0].text, /could not start: Docker went away.*npx -y @ihorleleka\/wiki-kit@\d+\.\d+\.\d+ start \./s);
  }, { respond: (message, res) => message.id === "read" && res.socket.destroy() });
});

// --- Cancellation ---
test("cancel during warm-up: the write is dropped without a reply", async () => {
  await withWarming(async ({ handler, output, requests, send, gate, until }) => {
    handler.begin();
    await send(initialize);
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    output.length = 0;
    await send(toolCall(1, "wiki_write"));
    await send(toolCall("1", "wiki_write")); // a different ID
    await send(toolCall(2, "wiki_write"));
    await send(cancel(1));
    await send(cancel(2));
    gate.resolve();
    await until(() => output.length === 1);
    await handler.idle();
    assert.deepEqual(output.map(m => m.id), ["1"]);
    assert.deepEqual(requests.filter(r => r.method === "tools/call").map(r => r.id), ["1"]);
    assert.ok(!methods(requests).includes("notifications/cancelled"), "the service never saw the request");
  });
});

test("cancel while queued behind another call: dropped; unknown and finished IDs are ignored", async () => {
  let release;
  await withWarming(async context => {
    const { handler, output, requests, send, until } = context;
    await ready(context);
    await send(toolCall("slow"));
    await send(toolCall("queued", "wiki_write"));
    await until(() => release);
    await send(cancel("queued"));
    await send(cancel("never-sent"));
    release();
    await until(() => output.length === 1);
    await send(cancel("slow"));
    await send(toolCall("after"));
    await handler.idle();
    assert.deepEqual(output.map(m => m.id), ["slow", "after"]);
    assert.deepEqual(requests.map(r => r.id), ["slow", "after"]);
  }, { respond: (message, res) => { if (message.id !== "slow") return false; release = () => reply(res, message); return true; } });
});

test("cancel in flight: reaches the service at once, no reply, the next call runs", async () => {
  let finishSlow;
  await withWarming(async context => {
    const { handler, output, requests, send, until } = context;
    await ready(context);
    await send(toolCall("slow", "wiki_write"));
    await send(toolCall("next"));
    await until(() => finishSlow);
    await send(cancel("slow"));
    await until(() => methods(requests).includes("notifications/cancelled"), 300);
    assert.deepEqual(requests.at(-1).params, { requestId: "slow", reason: "user" });
    finishSlow();
    await handler.idle();
    assert.deepEqual(output.map(m => m.id), ["next"]);
  }, { respond: (message, res) => {
    if (message.id !== "slow") return false;
    finishSlow = () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: "slow", error: { code: -32800, message: "Request cancelled" } })); };
    return true;
  } });
});

test("cancel in flight: a service that never answers does not hold up the queue", async () => {
  await withWarming(async context => {
    const { handler, output, requests, send, until } = context;
    await ready(context);
    await send(toolCall("stuck"));
    await send(toolCall("next"));
    await until(() => requests.length === 1);
    const started = Date.now();
    await send(cancel("stuck"));
    await until(() => output.length === 1);
    assert.ok(Date.now() - started < 4000);
    await handler.idle();
    assert.deepEqual(output.map(m => m.id), ["next"]);
  }, { timeoutMs: 20000, respond: message => message.id === "stuck" });
});

// --- Request time limits ---
test("while the service is still loading, a call gets the warm-up budget", async () => {
  let status = "starting";
  const respond = (message, res) => {
    if (message.method !== "tools/call") return false;
    setTimeout(() => reply(res, message), 400);
    return true;
  };
  await withWarming(async context => {
    const { output, send, until } = context;
    await ready(context);
    await send(toolCall("loading", "wiki_write"));
    await until(() => output.length === 1);
    assert.deepEqual(output[0].result, { ok: true });
    status = "ok";
    output.length = 0;
    await send(toolCall("ready", "wiki_write"));
    await until(() => output.length === 1);
    assertError(output, "ready");
    assert.match(output[0].error.message, /timeout.*may still have been applied/);
    output.length = 0;
    await send(toolCall("ready-read", "wiki_read"));
    await until(() => output.length === 1);
    assert.match(output[0].error.message, /timeout/);
    assert.doesNotMatch(output[0].error.message, /applied/);
  }, { timeoutMs: 100, warmupTimeoutMs: 3000, health: () => status, respond });
});

test("an oversized body is explained", async () => {
  await withWarming(async context => {
    const { output, send, until } = context;
    await ready(context);
    await send(toolCall("big", "wiki_write"));
    await until(() => output.length === 1);
    assertError(output, "big");
    assert.match(output[0].error.message, /too large/);
    assert.match(output[0].error.message, /split/i);
  }, { respond: (message, res) => { if (message.id !== "big") return false; res.writeHead(413); res.end("Request body too large"); return true; } });
});

// --- Change poller: /changes cursor, notice rules, overlap, integration ---
const { createChangePoller } = require("../runtime/run-wiki-manager.mcp.js");

const EPOCH = "epoch-1";
const changes = (seq, events = [], extra = {}) => ({ epoch: EPOCH, seq, events, reset: false, ...extra });
const ev = (seq, kind, path) => ({ seq, kind, path, uri: `wiki://notes/${path}` });
const LIST_CHANGED = { jsonrpc: "2.0", method: "notifications/resources/list_changed" };
const updatedNotice = uri => ({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri } });

// A poller whose fetchJson serves queued responses (an Error entry is thrown).
function stubPoller({ subscribed = [], ready = true, ...rest } = {}) {
  const queue = [];
  const urls = [];
  const sent = [];
  const poller = createChangePoller({
    changesUrl: new URL("http://127.0.0.1:1/changes"),
    intervalMs: 10,
    subscriptions: new Set(subscribed),
    clientReady: () => ready,
    writeJson: text => sent.push(JSON.parse(text)),
    fetchJson: async url => {
      urls.push(url);
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    ...rest,
  });
  return { poller, queue, urls, sent };
}

test("change poller: first poll records the cursor and sends nothing", async () => {
  const { poller, queue, urls, sent } = stubPoller({ subscribed: ["wiki://notes/a.md"] });
  queue.push(changes(7, [], { reset: true }), changes(7));
  await poller.pollOnce();
  assert.equal(urls[0].searchParams.get("since"), "0");
  assert.equal(urls[0].searchParams.has("epoch"), false, "no epoch is sent before one is known");
  assert.deepEqual(sent, []);
  await poller.pollOnce();
  assert.equal(urls[1].searchParams.get("since"), "7");
  assert.equal(urls[1].searchParams.get("epoch"), EPOCH);
});

test("change poller: created and deleted send one list_changed", async () => {
  const { poller, queue, sent } = stubPoller();
  queue.push(changes(1), changes(3, [ev(2, "created", "new.md"), ev(3, "deleted", "old.md")]));
  await poller.pollOnce();
  await poller.pollOnce();
  assert.deepEqual(sent, [LIST_CHANGED]);
});

test("change poller: updated sends updated only for subscribed uris, once each", async () => {
  const { poller, queue, sent } = stubPoller({ subscribed: ["wiki://notes/a.md", "wiki://tree", "wiki://graph"] });
  queue.push(changes(1), changes(3, [ev(2, "updated", "a.md"), ev(3, "updated", "a.md"), ev(3, "updated", "b.md")]));
  await poller.pollOnce();
  await poller.pollOnce();
  assert.deepEqual(sent, [updatedNotice("wiki://notes/a.md"), updatedNotice("wiki://tree"), updatedNotice("wiki://graph")]);
});

test("change poller: a refreshed (no note changed) event updates the queue, no list_changed", async () => {
  const { poller, queue, sent } = stubPoller({ subscribed: ["wiki://notes/a.md", "wiki://verification", "wiki://schema"] });
  const refreshed = { seq: 2, kind: "refreshed", path: "", uri: "wiki://verification" };
  queue.push(changes(1), changes(2, [refreshed]));
  await poller.pollOnce();
  await poller.pollOnce();
  assert.deepEqual(sent, [updatedNotice("wiki://verification"), updatedNotice("wiki://schema")]);
});

test("change poller: reset sends list_changed and every subscription", async () => {
  const { poller, queue, sent } = stubPoller({ subscribed: ["wiki://notes/a.md", "wiki://schema"] });
  queue.push(changes(5), { epoch: "epoch-2", seq: 1, events: [], reset: true }, { epoch: "epoch-2", seq: 1, events: [], reset: false });
  await poller.pollOnce();
  await poller.pollOnce();
  assert.deepEqual(sent, [LIST_CHANGED, updatedNotice("wiki://notes/a.md"), updatedNotice("wiki://schema")]);
});

test("change poller: no notices before notifications/initialized", async () => {
  let ready = false;
  const { poller, queue, sent } = stubPoller({ clientReady: () => ready, subscribed: ["wiki://notes/a.md"] });
  queue.push(changes(1), changes(2, [ev(2, "created", "a.md")]), changes(3, [ev(3, "created", "b.md")]));
  await poller.pollOnce();
  await poller.pollOnce();
  assert.deepEqual(sent, [], "the cursor advanced silently");
  ready = true;
  await poller.pollOnce();
  assert.deepEqual(sent, [LIST_CHANGED]);
});

test("change poller: a failed poll is silent and the next poll resumes from the old cursor", async () => {
  const { poller, queue, urls, sent } = stubPoller();
  queue.push(changes(4), new Error("service down"), changes(5, [ev(5, "created", "a.md")]));
  await poller.pollOnce();
  await poller.pollOnce();
  await poller.pollOnce();
  assert.equal(urls[2].searchParams.get("since"), "4");
  assert.deepEqual(sent, [LIST_CHANGED]);
});

test("change poller: polls never overlap", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const { poller } = stubPoller({
    fetchJson: async () => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 50));
      inFlight -= 1;
      return changes(0);
    },
  });
  poller.start();
  try {
    await eventually(() => calls >= 3);
  } finally {
    poller.stop();
  }
  assert.equal(maxInFlight, 1);
});

test("change poller: stop ends the chain", async () => {
  const { poller, urls } = stubPoller();
  poller.start();
  await new Promise(resolve => setTimeout(resolve, 60));
  poller.stop();
  const seen = urls.length;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(urls.length, seen);
});

test("change poller: a malformed event does not throw and the chain continues", async () => {
  const { poller, queue, urls, sent } = stubPoller();
  queue.push(changes(1), changes(2, [null, ev(2, "created", "a.md")]), changes(2));
  await poller.pollOnce();
  await poller.pollOnce();
  assert.deepEqual(sent, [LIST_CHANGED]);
  await poller.pollOnce();
  assert.equal(urls.length, 3);
});

test("change poller: a throwing poll does not end the loop", async () => {
  let calls = 0;
  const { poller } = stubPoller({
    fetchJson: async () => {
      calls += 1;
      if (calls === 1) return changes(1);
      if (calls === 2) return changes(2, [null]);
      return changes(2);
    },
    clientReady: () => true,
  });
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    poller.start();
    await eventually(() => calls >= 4);
  } finally {
    poller.stop();
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test("change poller: start is idempotent while the first poll is in flight", async () => {
  let calls = 0;
  let release;
  const gateP = new Promise(resolve => { release = resolve; });
  const { poller } = stubPoller({
    intervalMs: 1000,
    fetchJson: async () => {
      calls += 1;
      await gateP;
      return changes(0);
    },
  });
  poller.start();
  poller.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 1);
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  poller.stop();
});

test("change poller: a created note reaches the client as list_changed through the warming handler", async () => {
  await withWarming(async ({ handler, output, send, gate, until, changeQueue }) => {
    handler.begin();
    await send(initialize);
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    gate.resolve();
    await until(() => handler.getPhase() === "ready");
    changeQueue.push(changes(0), changes(1, [ev(1, "created", "n.md")]));
    await until(() => output.some(m => m.method === "notifications/resources/list_changed"));
    handler.idle();
  });
});

// --- The real runner process against a fake `docker` command ---
const fs = require("node:fs");
const path = require("node:path");
const { freePort, installExecutable, sleep, withFakeDocker } = require("./fixtures/fake-docker.cjs");
// Each has its own processes, ports and scratch directory, so they can overlap.
const runnerTest = (name, run) => tests.push({ name, run, parallel: true });
const servedBy = message => message.result?.content?.[0]?.text;

for (const clients of [2, 3]) {
  runnerTest(`cold start: ${clients} runners at once share one container`, async () => {
    await withFakeDocker(async ({ engine, start }) => {
      engine.startDelayMs = 1500; // the window in which the container is only "created"
      const runners = Array.from({ length: clients }, () => start());
      await Promise.all(runners.map(runner => runner.initialize()));
      const replies = await Promise.all(runners.map(runner => runner.call("wiki_tree")));
      assert.deepEqual(replies.map(servedBy), runners.map(() => "fake-wiki"));
      assert.equal(engine.count("create"), 1, engine.events.join("\n"));
      assert.equal(engine.count("rm"), 0, engine.events.join("\n"));
    });
  });
}

runnerTest("cold start: a name that is reserved but not visible yet is waited for", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    // While Docker fills a new volume, the name is taken but inspect finds nothing.
    let winner = null;
    engine.intercept = args => {
      if (winner || args[0] !== "run") return undefined;
      const add = () => { winner = engine.add({ name: "fake-wiki", port: Number(args[args.indexOf("-p") + 1].split(":")[1]), mounts: [] }); engine.start(winner.id); };
      if (engine.pendingWinner) return { code: 1, stderr: 'Conflict. The container name "/fake-wiki" is already in use by container "abc".' };
      engine.pendingWinner = true;
      setTimeout(add, 5000);
      return { code: 1, stderr: 'Conflict. The container name "/fake-wiki" is already in use by container "abc".' };
    };
    const runner = start();
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.equal(engine.count("create"), 1);
    assert.equal(engine.count("rm"), 0);
  });
});

runnerTest("cold start: a container that never leaves created is replaced, by ID", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    const stuck = engine.add({ name: "fake-wiki", port: Number(env.KB_PORT) });
    const runner = start();
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.deepEqual(engine.events.filter(event => event.startsWith("rm")), [`rm ${stuck.id}`]);
    const removals = engine.calls.filter(call => call.args[0] === "rm").map(call => call.args[call.args.length - 1]);
    assert.deepEqual(removals, [stuck.id], "removal must name the ID, never the reusable name");
  });
});

runnerTest("a stopped container is replaced once when two runners find it", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    engine.startDelayMs = 500;
    const old = engine.add({ name: "fake-wiki", port: Number(env.KB_PORT), status: "exited", finishedAt: "2026-01-01T00:00:00Z" });
    const runners = [start(), start()];
    await Promise.all(runners.map(runner => runner.initialize()));
    const replies = await Promise.all(runners.map(runner => runner.call("wiki_tree")));
    assert.deepEqual(replies.map(servedBy), ["fake-wiki", "fake-wiki"]);
    assert.equal(engine.count("create"), 2, "the old container plus one replacement");
    assert.deepEqual(engine.events.filter(event => event.startsWith("rm")), [`rm ${old.id}`]);
  });
});

const errorText = message => message.error?.message ?? (message.result?.isError ? servedBy(message) : undefined);

runnerTest("an open session recovers when its container is stopped", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    const runner = start();
    await runner.initialize();
    await runner.call("wiki_tree");
    await engine.stop("fake-wiki");
    assert.equal(servedBy(await runner.call("wiki_write", { path: "a.md" })), "fake-wiki");
    assert.equal(engine.executed.filter(call => call.name === "wiki_write").length, 1);
  });
});

runnerTest("an open session follows its container to another port", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    const runner = start();
    await runner.initialize();
    await runner.call("wiki_tree");
    const original = engine.find("fake-wiki");
    await engine.remove(original.id, true);
    const moved = engine.add({ ...original, status: "created", service: null, port: await freePort() });
    await engine.start(moved.id);
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.equal(engine.executed.at(-1).container, moved.id);
    assert.equal(engine.count("create"), 2, "the moved container is reused");
    assert.ok(env.KB_PORT);
  });
});

runnerTest("a write never lands in another repository's service that took over the port", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    const runner = start();
    await runner.initialize();
    await runner.call("wiki_tree");
    const { port } = engine.find("fake-wiki");
    await engine.remove("fake-wiki", true);
    const other = engine.add({ name: "other-wiki", port });
    await engine.start(other.id);
    const reply = await runner.call("wiki_write", { path: "secret.md" });
    assert.equal(servedBy(reply), "fake-wiki");
    assert.deepEqual(engine.executed.filter(call => call.container === other.id), []);
    // A new handshake from the client must not lead to the other service either.
    const second = engine.find("fake-wiki");
    await engine.remove(second.id, true);
    await engine.stop(other.id);
    other.port = second.port;
    await engine.start(other.id);
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_write", { path: "secret.md" })), "fake-wiki");
    assert.deepEqual(engine.executed.filter(call => call.container === other.id), []);
  });
});

runnerTest("another service that takes the port just before the handshake gets no write", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    const runner = start();
    await runner.initialize();
    await runner.call("wiki_tree");
    const own = engine.find("fake-wiki");
    // A restart ends the session; the port changes hands right after the next inspect.
    await engine.stop(own.id);
    await engine.start(own.id);
    let other = null;
    engine.intercept = async args => {
      if (other || args[0] !== "container") return undefined;
      const answer = engine.inspect(args.at(-1));
      await engine.remove(own.id, true);
      other = engine.add({ name: "other-wiki", port: own.port });
      await engine.start(other.id);
      return answer;
    };
    for (const name of ["a.md", "b.md"]) await runner.call("wiki_write", { path: name });
    assert.ok(other);
    assert.deepEqual(engine.executed.filter(call => call.container === other.id), []);
    assert.equal(servedBy(await runner.call("wiki_write", { path: "c.md" })), "fake-wiki");
  });
});

runnerTest("a container that Docker is restarting is waited for, not replaced", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    const runner = start();
    await runner.initialize();
    await runner.call("wiki_tree");
    // After a crash (no port for a while), and after a short stop by someone else.
    for (const status of ["restarting", "exited"]) {
      await engine.stop("fake-wiki", status);
      const reply = runner.call("wiki_tree");
      const inspected = engine.calls.length;
      await eventually(() => engine.calls.slice(inspected).filter(call => call.args[0] === "container").length >= 2);
      await engine.start("fake-wiki");
      assert.equal(servedBy(await reply), "fake-wiki");
      assert.equal(engine.count("rm"), 0, status);
    }
  });
});

runnerTest("a container that never gets a port is replaced after a while", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    const stuck = engine.add({ name: "fake-wiki", port: Number(env.KB_PORT), status: "restarting" });
    const runner = start();
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.ok(!engine.find(stuck.id));
  });
});

runnerTest("a notification does not start a stopped container again", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    const runner = start();
    await runner.initialize();
    await runner.call("wiki_tree");
    await engine.stop("fake-wiki");
    for (let i = 0; i < 2; i += 1) runner.send({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
    await sleep(4000); // longer than a stopped container is given
    assert.equal(engine.count("create"), 1);
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
  });
});

runnerTest("clients with another bind address are told so, and nobody's container is removed", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    const exposed = engine.add({ name: "fake-wiki", port: Number(env.KB_PORT), hostIp: "0.0.0.0" });
    await engine.start(exposed.id);
    const local = start();
    await local.initialize();
    const text = errorText(await local.call("wiki_write", { path: "a.md" }));
    assert.match(text, /0\.0\.0\.0.*127\.0\.0\.1.*KB_BIND_ADDRESS.*wiki-kit@\S+ restart \./s);
    assert.deepEqual(engine.executed, [], "never through an exposed container");
    const remote = start({ KB_BIND_ADDRESS: "0.0.0.0", KB_ALLOW_NETWORK_EXPOSURE: "1" });
    await remote.initialize();
    assert.equal(servedBy(await remote.call("wiki_tree")), "fake-wiki");
    assert.equal(engine.count("rm"), 0);

    // An open session must notice too, when the same port is published differently.
    await engine.remove(exposed.id, true);
    assert.equal(servedBy(await local.call("wiki_tree")), "fake-wiki");
    const own = engine.find("fake-wiki");
    await engine.stop(own.id);
    own.hostIp = "0.0.0.0";
    await engine.start(own.id);
    engine.executed.length = 0;
    assert.match(errorText(await local.call("wiki_write", { path: "a.md" })), /0\.0\.0\.0/);
    assert.deepEqual(engine.executed, []);
  });
});

runnerTest("a long spelling of the IPv6 loopback address is the same address", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    const running = engine.add({ name: "fake-wiki", port: Number(env.KB_PORT), hostIp: "::1" });
    await engine.start(running.id);
    const runner = start({ KB_BIND_ADDRESS: "0:0:0:0:0:0:0:1" });
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.equal(engine.count("rm"), 0);
  });
});

runnerTest("clients that reach the repository through a link share one container", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    const root = path.join(repository, "checkout");
    const main = path.join(repository, "main");
    makeRepository(main);
    git(main, "worktree", "add", "-q", "--detach", root);
    link(root, path.join(repository, "alias"));
    link(repository, path.join(repository, "again"));
    for (const cwd of [root, path.join(repository, "alias"), path.join(repository, "again", "checkout"), root]) {
      const runner = start({}, cwd);
      await runner.initialize();
      assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    }
    assert.equal(engine.count("create"), 1, engine.events.join("\n"));
  });
});

runnerTest("a container with other service settings is kept, with one warning that names them", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    const first = start({ KB_STALENESS_DAYS: "30" });
    await first.initialize();
    await first.call("wiki_tree");
    assert.doesNotMatch(first.stderr, /Warning/);
    const second = start({ KB_TOP_K: "20" });
    await second.initialize();
    await second.call("wiki_tree");
    const { id } = engine.find("fake-wiki");
    await engine.stop(id);
    await engine.start(id);
    await second.call("wiki_tree");
    const warnings = second.stderr.split("\n").filter(line => line.startsWith("Warning"));
    assert.equal(warnings.length, 1, second.stderr);
    assert.match(warnings[0], /KB_TOP_K=8 \(this session: 20\).*KB_STALENESS_DAYS=30 \(this session: not set\).*restart \./);
    assert.equal(engine.count("rm"), 0);
  });
});

runnerTest("a slow docker info is waited for", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    engine.intercept = async args => { if (args[0] === "info") await sleep(17000); };
    const runner = start();
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.equal(engine.calls.filter(call => call.args[0] === "info").length, 1);
  });
});

runnerTest("blocking startup recovers too, attach-only never starts a container", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    const runner = start({ KB_LAZY_INIT: "0" });
    await runner.initialize();
    await runner.call("wiki_tree");
    const attached = start({ KB_ATTACH_ONLY: "1" });
    await attached.initialize();
    assert.equal(servedBy(await attached.call("wiki_tree")), "fake-wiki");
    await engine.stop("fake-wiki");
    assert.match(errorText(await attached.call("wiki_tree")), /attach-only/);
    assert.equal(engine.count("create"), 1);
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
  });
});

runnerTest("attaching to a container with another image warns and names the fix", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    const running = engine.add({ name: "fake-wiki", image: "wiki:old", port: Number(env.KB_PORT) });
    await engine.start(running.id);
    const runner = start({ KB_IMAGE: "wiki:new" });
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.match(runner.stderr, /wiki:old/);
    assert.match(runner.stderr, /wiki:new/);
    assert.match(runner.stderr, /npx -y @ihorleleka\/wiki-kit@\d+\.\d+\.\d+ restart \./);
    assert.equal(engine.count("rm"), 0, "never replaced automatically");
    // Two names for one image are not a difference.
    engine.images.set("wiki:alias", running.imageId);
    const alias = start({ KB_IMAGE: "wiki:alias" });
    await alias.initialize();
    await alias.call("wiki_tree");
    assert.doesNotMatch(alias.stderr, /wiki:old/);
  });
});

runnerTest("allowed host names reach the container, and exposure without them warns", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    const exposed = { KB_BIND_ADDRESS: "0.0.0.0", KB_ALLOW_NETWORK_EXPOSURE: "1" };
    const runner = start(exposed);
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.match(runner.stderr, /Warning: .*0\.0\.0\.0.*KB_ALLOWED_HOSTS/);
    assert.ok(!engine.find("fake-wiki").env.some(entry => entry.startsWith("KB_ALLOWED_HOSTS")));
    await engine.remove("fake-wiki", true);
    const listed = start({ ...exposed, KB_ALLOWED_HOSTS: "wiki.example.test" });
    await listed.initialize();
    await listed.call("wiki_tree");
    assert.doesNotMatch(listed.stderr, /Warning/);
    assert.ok(engine.find("fake-wiki").env.includes("KB_ALLOWED_HOSTS=wiki.example.test"));
    const local = start({ KB_CONTAINER_NAME: "local-wiki" });
    await local.initialize();
    await local.call("wiki_tree");
    assert.doesNotMatch(local.stderr, /Warning/);
  });
});

runnerTest("the runner names a loopback host even when it connects through another address", async () => {
  if (process.platform === "darwin") return; // macOS has no 127.0.0.2 by default
  await withFakeDocker(async ({ engine, start }) => {
    // The service refuses any other Host, for health, MCP and change requests alike.
    for (const mode of [{}, { KB_LAZY_INIT: "0" }]) {
      const runner = start({ KB_BIND_ADDRESS: "127.0.0.2", KB_ALLOW_NETWORK_EXPOSURE: "1", KB_CHANGE_POLL_MS: "50", ...mode });
      await runner.initialize();
      assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    }
    await sleep(500); // some polls
    assert.deepEqual(engine.refusedHosts, []);
  });
});

runnerTest("docker comes from PATH, never from the repository", async () => {
  await withFakeDocker(async ({ engine, repository, start, bin }) => {
    const planted = path.join(repository, "node_modules", ".bin");
    installExecutable(repository);
    installExecutable(planted);
    // npx puts the project's node_modules/.bin on PATH.
    const runner = start({ PATH: ["", ".", repository, planted, bin].join(path.delimiter) });
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    const used = new Set(engine.calls.map(call => path.dirname(call.execPath)));
    assert.deepEqual([...used], [bin]);
  });
});

runnerTest("a docker daemon that never answers is reported within the time limit", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    engine.intercept = args => (args[0] === "info" ? { hang: true } : undefined);
    const runner = start({ KB_DOCKER_DAEMON_TIMEOUT_MS: "500" });
    await runner.initialize();
    assert.match(errorText(await runner.call("wiki_tree", {}, 30000)), /Docker is slow to answer.*did not answer/s);
  });
});

runnerTest("a refused DOCKER_HOST is reported as Docker being unavailable", async () => {
  await withFakeDocker(async ({ engine, start }) => {
    engine.intercept = () => ({ code: 1, stderr: 'error during connect: Get "http://127.0.0.1:1/v1.54/info": dial tcp 127.0.0.1:1: connect: connection refused' });
    const runner = start({ KB_DOCKER_DAEMON_TIMEOUT_MS: "10000", DOCKER_HOST: "tcp://127.0.0.1:1" });
    await runner.initialize();
    // A last try that is cut off by the limit does not turn "refused" into "slow".
    await eventually(() => engine.calls.length >= 1);
    engine.intercept = () => ({ hang: true });
    const text = errorText(await runner.call("wiki_tree"));
    assert.match(text, /engine is unavailable/);
    assert.match(text, /DOCKER_HOST/);
  });
});

runnerTest("a busy port: another one is used, or a fixed one is named", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    engine.busyPorts.add(Number(env.KB_PORT));
    const fixed = start({ KB_FIND_FREE_PORT: "0" });
    await fixed.initialize();
    const text = errorText(await fixed.call("wiki_tree"));
    assert.match(text, new RegExp(`Port ${env.KB_PORT} .*already in use`));
    assert.match(text, /KB_PORT/);
    assert.equal(engine.find("fake-wiki"), undefined, "the container that could not start is removed");
    const flexible = start();
    await flexible.initialize();
    assert.equal(servedBy(await flexible.call("wiki_tree")), "fake-wiki");
    assert.notEqual(engine.find("fake-wiki").port, Number(env.KB_PORT));
  });
});

runnerTest("an invalid timeout value is one clear line, not a stack trace", async () => {
  await withFakeDocker(async ({ start }) => {
    for (const value of ["abc", "0", "9999999999"]) {
      const runner = start({ KB_WARMUP_TIMEOUT_MS: value });
      assert.equal(await bounded(runner.exited, 10000), 1);
      assert.match(runner.stderr, new RegExp(`^Invalid KB_WARMUP_TIMEOUT_MS "${value}"[^\\n]*\\n$`));
    }
  });
});

runnerTest("bad input before and after initialize gets JSON-RPC errors and blocks nothing", async () => {
  await withFakeDocker(async ({ start }) => {
    const runner = start();
    runner.write("npm notice: hello\nnot json\n");
    await runner.initialize();
    assert.deepEqual(runner.messages.slice(0, 2).map(m => [m.id, m.error?.code]), [[null, -32700], [null, -32700]]);
    runner.messages.length = 0;
    runner.write('{"jsonrpc":"2.0","id":7,\n');
    runner.send([rpc("in-batch", "ping"), { jsonrpc: "2.0", method: "notifications/x" }]);
    runner.send([]);
    runner.send(42);
    runner.send({ jsonrpc: "2.0", id: "no-method" });
    runner.send(rpc("after", "ping"));
    await runner.waitFor(m => m.id === "after");
    assert.deepEqual(runner.messages.map(m => [m.id, m.error?.code]), [
      [null, -32700], ["in-batch", -32600], [null, -32600], [null, -32600], ["no-method", -32600], ["after", undefined],
    ]);
  });
});

// --- Git worktrees and submodules: .git is a file that points outside the mount ---
const { execFileSync } = require("node:child_process");
const git = (cwd, ...args) => execFileSync("git", [
  "-c", "user.name=verify", "-c", "user.email=verify@example.invalid", "-c", "protocol.file.allow=always", ...args,
], { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
const portable = file => path.resolve(file).replace(/\\/g, "/").toLowerCase();
const gitSetup = container => ({
  mount: container.mounts.find(([, target]) => target === "/repository-git"),
  env: Object.fromEntries(container.env.filter(entry => entry.startsWith("GIT_")).map(entry => entry.split(/=(.*)/s).slice(0, 2))),
});
function makeRepository(directory) {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, "init", "-q");
  git(directory, "commit", "-q", "--allow-empty", "-m", "first");
}

runnerTest("git worktree: the common git dir is mounted read-only and git is pointed at it", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    const main = path.join(repository, "main");
    const worktree = path.join(repository, "linked");
    makeRepository(main);
    git(main, "worktree", "add", "-q", "--detach", worktree);
    const runner = start({}, worktree);
    await runner.initialize();
    await runner.call("wiki_tree");
    const expected = {
      GIT_DIR: "/repository-git/worktrees/linked", GIT_COMMON_DIR: "/repository-git", GIT_WORK_TREE: "/repository",
    };
    const first = engine.find("fake-wiki");
    assert.deepEqual(gitSetup(first).env, expected);
    assert.equal(portable(gitSetup(first).mount[0]), portable(path.join(main, ".git")));
    assert.equal(gitSetup(first).mount[2], "ro");

    // Relative gitdir lines (git 2.48+ worktree.useRelativePaths) mean the same.
    fs.rmSync(path.join(worktree, ".git")); // git hides it, and Windows refuses to overwrite hidden files
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: ../main/.git/worktrees/linked\n");
    const again = start({}, worktree);
    await again.initialize();
    await again.call("wiki_tree");
    assert.equal(engine.find("fake-wiki").id, first.id, "same layout, same container");

    // A container without the git mount is stale, like one with a wrong wiki mount.
    first.mounts = first.mounts.filter(([, target]) => target !== "/repository-git");
    const replacing = start({}, worktree);
    await replacing.initialize();
    await replacing.call("wiki_tree");
    assert.notEqual(engine.find("fake-wiki").id, first.id);
    assert.deepEqual(gitSetup(engine.find("fake-wiki")).env, expected);
  });
});

runnerTest("git submodule: its git dir is mounted", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    const library = path.join(repository, "library");
    const main = path.join(repository, "main");
    makeRepository(library);
    makeRepository(main);
    git(main, "submodule", "add", "-q", library, "vendor/library");
    const runner = start({}, path.join(main, "vendor", "library"));
    await runner.initialize();
    await runner.call("wiki_tree");
    const setup = gitSetup(engine.find("fake-wiki"));
    assert.deepEqual(setup.env, { GIT_DIR: "/repository-git", GIT_WORK_TREE: "/repository" });
    assert.equal(portable(setup.mount[0]), portable(path.join(main, ".git", "modules", "vendor", "library")));
  });
});

runnerTest("git worktree: relative paths on both sides, and pointers that do not come back", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    const main = path.join(repository, "main");
    const linked = path.join(repository, "linked");
    makeRepository(main);
    git(main, "worktree", "add", "-q", "--detach", linked);
    const pointBack = content => fs.writeFileSync(path.join(main, ".git", "worktrees", "linked", "gitdir"), content);
    const mountFor = async (root, name) => {
      const runner = start({ KB_CONTAINER_NAME: name }, root);
      await runner.initialize();
      assert.equal(servedBy(await runner.call("wiki_tree")), name);
      return gitSetup(engine.find(name)).mount?.[0];
    };
    const common = portable(path.join(main, ".git"));
    // extensions.relativeWorktrees writes this path relative to the git dir.
    pointBack("../../../../linked/.git\n");
    assert.equal(portable(await mountFor(linked, "relative-wt")), common);

    // An unpacked archive can carry any .git file; the other project never named it.
    const crafted = path.join(repository, "crafted");
    fs.mkdirSync(crafted);
    for (const [i, target] of [path.join(main, ".git", "worktrees", "linked"), path.join(main, ".git")].entries()) {
      fs.writeFileSync(path.join(crafted, ".git"), `gitdir: ${target}\n`);
      assert.equal(await mountFor(crafted, `crafted-${i}`), undefined, target);
    }
    // Everything the check reads may be crafted when the git dir is in the checkout.
    fs.mkdirSync(path.join(repository, "objects"));
    fs.mkdirSync(path.join(crafted, "g"));
    for (const [name, content] of [["HEAD", "x"], ["commondir", "../.."], ["gitdir", "../.git"]]) {
      fs.writeFileSync(path.join(crafted, "g", name), `${content}\n`);
    }
    fs.writeFileSync(path.join(crafted, ".git"), "gitdir: ./g\n");
    assert.equal(await mountFor(crafted, "crafted-parent"), undefined);
    pointBack(`${path.join(repository, "elsewhere", ".git")}\n`); // moved, not repaired yet
    assert.equal(await mountFor(linked, "moved-wt"), undefined);
  });
});

runnerTest("git submodule: a git dir that belongs to another checkout is not mounted", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    const library = path.join(repository, "library");
    const main = path.join(repository, "main");
    makeRepository(library);
    makeRepository(main);
    git(main, "submodule", "add", "-q", library, "vendor/library");
    const crafted = path.join(repository, "crafted");
    fs.mkdirSync(crafted);
    fs.writeFileSync(path.join(crafted, ".git"), `gitdir: ${path.join(main, ".git", "modules", "vendor", "library")}\n`);
    const runner = start({}, crafted);
    await runner.initialize();
    await runner.call("wiki_tree");
    assert.equal(gitSetup(engine.find("fake-wiki")).mount, undefined);
  });
});

// --- The fixture itself: a failing test must not keep the process alive ---
for (const [moment, breakIt] of [
  ["while containers start and go", `
    engine.startDelayMs = 300;
    const first = engine.add({ name: "a", port: await freePort() });
    engine.start(first.id);
    engine.remove(first.id, true);
    const running = engine.add({ name: "b", port: await freePort() });
    engine.startDelayMs = 0;
    await engine.start(running.id);
    engine.containers.delete(running.id);`],
  ["while the runner waits for docker", `
    engine.intercept = () => ({ hang: true });
    const runner = start();
    await runner.initialize();
    runner.call("wiki_tree").catch(() => {});`],
  ["while the engine itself fails", `
    engine.intercept = () => { throw new Error("broken engine"); };
    await start().initialize();
    await sleep(500);`],
]) {
  runnerTest(`fixture: a test that fails ${moment} leaves nothing open`, async () => {
    const script = `const { freePort, sleep, withFakeDocker } = require(${JSON.stringify(require.resolve("./fixtures/fake-docker.cjs"))});
      withFakeDocker(async ({ engine, start }) => { ${breakIt}\n throw new Error("on purpose"); })
        .catch(error => { console.log(error.message); process.exitCode = 1; });`;
    const child = require("node:child_process").spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
    try {
      const code = await bounded(new Promise(resolve => child.on("close", resolve)), 40000);
      assert.equal(code, 1);
      assert.equal(output.trim(), "on purpose");
    } finally {
      child.kill("SIGKILL");
    }
  });
}

// --- What gets mounted read-write ---
const link = (target, file) => fs.symlinkSync(target, file, "junction"); // needs no privilege on Windows

runnerTest("a wiki that links outside the repository is refused, also for an existing container", async () => {
  await withFakeDocker(async ({ engine, repository, start, env }) => {
    const root = path.join(repository, "checkout");
    const outside = path.join(repository, "outside");
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    link(outside, path.join(root, "wiki"));
    const runner = start({}, root);
    await runner.initialize();
    const text = errorText(await runner.call("wiki_tree"));
    assert.ok(text.includes(path.join(root, "wiki")) && text.includes(outside), text);
    assert.match(text, /Replace the link .*, then run "npx \S* \S+ restart \."/, "a running container would keep the old target");
    assert.equal(engine.count("create"), 0);

    // A container from before the check, or from before the link was committed.
    const old = engine.add({ name: "fake-wiki", port: Number(env.KB_PORT), mounts: [[path.join(root, "wiki"), "/workspace/wiki"]] });
    await engine.start(old.id);
    assert.match(errorText(await runner.call("wiki_write", { path: "a.md" })), /outside/);
    assert.deepEqual(engine.executed, []);

    fs.rmdirSync(outside); // a link to nothing is no better: Docker would create it
    assert.match(errorText(await runner.call("wiki_tree")), /outside|does not exist/);
  });
});

runnerTest("a link swapped in while the container starts is noticed, and the container removed", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    const root = path.join(repository, "checkout");
    const outside = path.join(repository, "outside");
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    engine.intercept = args => {
      if (args[0] !== "run") return undefined;
      fs.rmdirSync(path.join(root, "wiki"));
      link(outside, path.join(root, "wiki"));
      return undefined;
    };
    const runner = start({}, root);
    await runner.initialize();
    assert.match(errorText(await runner.call("wiki_write", { path: "a.md" })), /outside/);
    assert.deepEqual(engine.executed, []);
    assert.equal(engine.find("fake-wiki"), undefined);
  });
});

runnerTest("links that stay inside the repository, or lead to it, still work", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    const root = path.join(repository, "checkout");
    fs.mkdirSync(path.join(root, "docs", "notes"), { recursive: true });
    link(path.join(root, "docs", "notes"), path.join(root, "wiki"));
    link(root, path.join(repository, "alias"));
    const runner = start({}, path.join(repository, "alias"));
    await runner.initialize();
    assert.equal(servedBy(await runner.call("wiki_tree")), "fake-wiki");
    assert.equal(engine.count("create"), 1);
  });
});

runnerTest("volume settings must be volume names, not host paths", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    for (const name of ["KB_VOLUME", "HF_CACHE_VOLUME"]) {
      for (const value of [repository, "./data", "../data", "name:/etc", "~"]) {
        const runner = start({ [name]: value });
        await runner.initialize();
        assert.match(errorText(await runner.call("wiki_tree")), new RegExp(`${name}.*volume name`), value);
      }
    }
    assert.equal(engine.count("create"), 0);
  });
});

runnerTest("a replacement keeps the restart policy of the container it replaces", async () => {
  await withFakeDocker(async ({ engine, start, env }) => {
    const stopped = { name: "fake-wiki", port: Number(env.KB_PORT), status: "exited", finishedAt: "2026-01-01T00:00:00Z" };
    const policyAfter = async (restartPolicy, extraEnv = {}) => {
      const old = engine.add({ ...stopped, restartPolicy });
      const runner = start(extraEnv);
      await runner.initialize();
      await runner.call("wiki_tree");
      const { id, restartPolicy: policy } = engine.find("fake-wiki");
      assert.notEqual(id, old.id);
      await runner.close();
      await engine.remove(id, true);
      return `${policy.Name}:${policy.MaximumRetryCount}`;
    };
    assert.equal(await policyAfter({ Name: "unless-stopped", MaximumRetryCount: 0 }), "unless-stopped:0");
    assert.equal(await policyAfter({ Name: "on-failure", MaximumRetryCount: 3 }), "on-failure:3");
    assert.equal(await policyAfter({ Name: "unless-stopped", MaximumRetryCount: 0 }, { KB_RESTART_POLICY: "no" }), "no:0");

    // Another runner may create the replacement without having seen the old one.
    const old = engine.add({ ...stopped, restartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 } });
    engine.intercept = async args => {
      if (args[0] !== "rm" || args.at(-1) !== old.id) return undefined;
      const reply = await engine.remove(old.id, false);
      const other = engine.add({ name: "fake-wiki", port: Number(env.KB_PORT) });
      await engine.start(other.id);
      return reply;
    };
    const runner = start();
    await runner.initialize();
    await runner.call("wiki_tree");
    assert.equal(engine.find("fake-wiki").restartPolicy.Name, "unless-stopped");
  });
});

runnerTest("an ordinary checkout or an unusable .git file gets no git mount", async () => {
  await withFakeDocker(async ({ engine, repository, start }) => {
    const plain = path.join(repository, "plain");
    makeRepository(plain);
    const files = ["gitdir: ../missing/.git/worktrees/x\n", "not a git file\n", `gitdir: ${path.join(repository, "stray")}\n`];
    fs.mkdirSync(path.join(repository, "stray")); // exists, but is no git dir
    const roots = [plain, ...files.map((content, i) => {
      const root = path.join(repository, `odd-${i}`);
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root, ".git"), content);
      return root;
    })];
    for (const [i, root] of roots.entries()) {
      const runner = start({ KB_CONTAINER_NAME: `plain-${i}` }, root);
      await runner.initialize();
      assert.equal(servedBy(await runner.call("wiki_tree")), `plain-${i}`);
      assert.deepEqual(gitSetup(engine.find(`plain-${i}`)), { mount: undefined, env: {} });
    }
  });
});

// With KB_LAZY_INIT=0 the handshake is the service's own; the notice is added to it.
// The stand-in's runners otherwise have the check switched off.
runnerTest("update notice: runner: a blocking start announces it too", async () => {
  const { COMPATIBILITY } = require("../runtime/wiki-manager-contract.js");
  const { updateNotice } = require("../runtime/update-check.js");
  const notice = updateNotice({ currentVersion: COMPATIBILITY.wikiKitVersion, version: "999.0.0" });
  await withFakeDocker(async ({ repository, start }) => {
    // Checked just now, so no request is made.
    fs.writeFileSync(path.join(repository, "release.json"), JSON.stringify({ checkedAt: Date.now(), version: "999.0.0", publishedAt: 0 }));
    const env = { KB_LAZY_INIT: "0", KB_STATE_DIR: repository };
    for (const [extra, added] of [[{ KB_UPDATE_CHECK: "1", CI: "" }, [notice]], [{}, []]]) {
      const runner = start({ ...env, ...extra });
      assert.equal((await runner.initialize()).result.instructions, added[0]);
      const { content } = (await runner.call("wiki_tree")).result;
      assert.deepEqual(content.map(block => block.text), ["fake-wiki", ...added]);
    }
  });
});

// Far above a normal run, which takes half a minute, or a few on a busy machine.
const TIME_LIMIT_MS = 10 * 60 * 1000;

(async () => {
  let failed = 0;
  const running = new Set();
  const limit = setTimeout(() => {
    console.error(`FAIL time limit of ${TIME_LIMIT_MS / 1000}s reached while running: ${[...running].join("; ") || "(no test)"}`);
    process.exit(1);
  }, TIME_LIMIT_MS);
  const started = performance.now();
  const selected = tests.filter(({ name }) => !process.argv[2] || name.includes(process.argv[2]));
  const runAll = async (queue) => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      running.add(next.name);
      try {
        await next.run();
        console.log(`PASS ${next.name}`);
      } catch (error) {
        failed += 1;
        console.error(`FAIL ${next.name}\n${error.stack || error}`);
      } finally {
        running.delete(next.name);
      }
    }
  };
  await runAll(selected.filter(({ parallel }) => !parallel));
  const overlapping = selected.filter(({ parallel }) => parallel);
  await Promise.all([1, 2, 3].map(() => runAll(overlapping)));
  console.log(`${selected.length - failed}/${selected.length} HTTP bridge tests passed (${Math.round(performance.now() - started)}ms); loopback only, no Docker.`);
  if (failed) process.exitCode = 1;
  clearTimeout(limit);
  // Everything should be closed by now. If not, say so, but end anyway.
  setTimeout(() => {
    console.error(`Still open after the last test: ${process.getActiveResourcesInfo().join(", ")}. Exiting.`);
    process.exit();
  }, 2000).unref();
})().catch(error => {
  console.error(error.stack || error);
  process.exit(1);
});
