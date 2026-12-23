#!/usr/bin/env node
"use strict";

// Regression tests for the update check: temporary state folders and a fake fetch, never npm.
// Run: node scripts/verify-update-check.js [part of a test name]
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  availableUpdate,
  compareVersions,
  dismissUpdate,
  isUpdateCheckEnabled,
  refreshRelease,
  repositoryKey,
  updateNotice,
} = require("../runtime/update-check.js");
const { canonicalRepositoryRoot } = require("../runtime/wiki-manager-contract.js");

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-12-20T00:00:00Z");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-kit-update-check-"));
const newStateDir = () => fs.mkdtempSync(path.join(temporary, "state-"));

function registry(latest, publishedAt = START - 25 * HOUR) {
  const requests = [];
  const body = { "dist-tags": { latest }, time: { [latest]: new Date(publishedAt).toISOString() } };
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => body };
  };
  return { requests, fetchImpl };
}
function rejecting() {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push({ url });
    throw new Error("offline");
  };
  return { requests, fetchImpl };
}
const offer = (stateDir, now = START, key = "repo", currentVersion = "0.8.0") =>
  availableUpdate({ currentVersion, key, stateDir, now });

const tests = [];
const test = (name, run) => tests.push({ name, run });

test("offers a newer version", async () => {
  const stateDir = newStateDir();
  const npm = registry("0.9.0");
  await refreshRelease({ stateDir, now: START, fetchImpl: npm.fetchImpl });
  assert.equal(offer(stateDir), "0.9.0");
  assert.equal(npm.requests[0].url, "https://registry.npmjs.org/@ihorleleka%2Fwiki-kit");
  assert.deepEqual(Object.keys(npm.requests[0].options), ["signal"], "nothing identifying is sent");
  assert.ok(npm.requests[0].options.signal instanceof AbortSignal);
});

test("compares numbers", async () => {
  assert.ok(compareVersions("0.10.0", "0.9.0") > 0);
  assert.ok(compareVersions("0.9.0", "1.0.0") < 0);
  assert.equal(compareVersions("0.9.0", "0.9.0"), 0);
  for (const other of ["1.0.0-rc.1", "1.0", "v1.0.0", "1.0.0\n", "latest", undefined, 1]) {
    assert.equal(compareVersions(other, "0.9.0"), null, String(other));
    assert.equal(compareVersions("0.9.0", other), null, String(other));
  }
});

test("offers nothing older, equal or prerelease", async () => {
  for (const latest of ["0.7.0", "0.8.0", "0.9.0-rc.1"]) {
    const stateDir = newStateDir();
    await refreshRelease({ stateDir, now: START, fetchImpl: registry(latest).fetchImpl });
    assert.equal(offer(stateDir), null, latest);
  }
});

test("waits 24 hours", async () => {
  const stateDir = newStateDir();
  const npm = registry("0.9.0", START - 23 * HOUR);
  await refreshRelease({ stateDir, now: START, fetchImpl: npm.fetchImpl });
  assert.equal(offer(stateDir), null);
  await refreshRelease({ stateDir, now: START + HOUR / 2, fetchImpl: npm.fetchImpl });
  assert.equal(npm.requests.length, 1, "still too young, so not asked again");
  assert.equal(offer(stateDir, START + 2 * HOUR), null, "npm has not confirmed it since");
  await refreshRelease({ stateDir, now: START + 2 * HOUR, fetchImpl: npm.fetchImpl });
  assert.equal(npm.requests.length, 2, "old enough now, so asked again before the usual 24 hours");
  assert.equal(offer(stateDir, START + 2 * HOUR), "0.9.0");
  await refreshRelease({ stateDir, now: START + 3 * HOUR, fetchImpl: npm.fetchImpl });
  assert.equal(npm.requests.length, 2);
});

test("never offers a withdrawn version", async () => {
  const stateDir = newStateDir();
  await refreshRelease({ stateDir, now: START + HOUR, fetchImpl: registry("0.9.0", START).fetchImpl });
  // Two hours after the release `latest` is moved back.
  const npm = registry("0.8.0", START - 500 * HOUR);
  for (let hours = 2; hours <= 80; hours += 1) {
    assert.equal(offer(stateDir, START + hours * HOUR), null, `after ${hours} hours`);
    await refreshRelease({ stateDir, now: START + hours * HOUR, fetchImpl: npm.fetchImpl });
    assert.equal(offer(stateDir, START + hours * HOUR), null, `after ${hours} hours and a check`);
  }
});

test("a confirmation that fails is retried after one hour", async () => {
  const stateDir = newStateDir();
  await refreshRelease({ stateDir, now: START + 23 * HOUR, fetchImpl: registry("0.9.0", START).fetchImpl });
  const npm = rejecting();
  for (const minutes of [0, 30, 61]) {
    await refreshRelease({ stateDir, now: START + 24 * HOUR + minutes * 60 * 1000, fetchImpl: npm.fetchImpl });
    assert.equal(offer(stateDir, START + 26 * HOUR), null);
  }
  assert.equal(npm.requests.length, 2);
});

test("an old answer is not used", async () => {
  const stateDir = newStateDir();
  await refreshRelease({ stateDir, now: START, fetchImpl: registry("0.9.0").fetchImpl });
  const week = 7 * 24 * HOUR;
  assert.equal(offer(stateDir, START + week - 1), "0.9.0");
  assert.equal(offer(stateDir, START + week), null);
  await refreshRelease({ stateDir, now: START + week, fetchImpl: rejecting().fetchImpl });
  assert.equal(offer(stateDir, START + week), null, "a failure does not make it newer");
  await refreshRelease({ stateDir, now: START + week + HOUR, fetchImpl: registry("0.9.1").fetchImpl });
  assert.equal(offer(stateDir, START + week + HOUR), "0.9.1");
});

test("asks once per 24 hours", async () => {
  const stateDir = newStateDir();
  const npm = registry("0.9.0");
  for (const hours of [0, 23, 25]) {
    await refreshRelease({ stateDir, now: START + hours * HOUR, fetchImpl: npm.fetchImpl });
  }
  assert.equal(npm.requests.length, 2);
});

test("retries a failure after one hour", async () => {
  const stateDir = newStateDir();
  await refreshRelease({ stateDir, now: START - 25 * HOUR, fetchImpl: registry("0.9.0", START - 50 * HOUR).fetchImpl });
  const npm = rejecting();
  for (const minutes of [0, 30, 61]) {
    await refreshRelease({ stateDir, now: START + minutes * 60 * 1000, fetchImpl: npm.fetchImpl });
  }
  assert.equal(npm.requests.length, 2);
  assert.equal(offer(stateDir), "0.9.0");
});

test("an error status or malformed body is a failure", async () => {
  const answer = (body, ok = true) => async () => ({ ok, json: async () => body });
  const failures = {
    "error status": answer({ "dist-tags": { latest: "1.0.0" }, time: { "1.0.0": "2026-12-01T00:00:00Z" } }, false),
    "not JSON": async () => ({ ok: true, json: async () => JSON.parse("<html>") }),
    "no body": answer(null),
    "no latest tag": answer({ "dist-tags": {}, time: {} }),
    "no publish time": answer({ "dist-tags": { latest: "1.0.0" } }),
    "bad publish time": answer({ "dist-tags": { latest: "1.0.0" }, time: { "1.0.0": "soon" } }),
  };
  for (const [name, fetchImpl] of Object.entries(failures)) {
    const stateDir = newStateDir();
    await refreshRelease({ stateDir, now: START - 25 * HOUR, fetchImpl: registry("0.9.0", START - 50 * HOUR).fetchImpl });
    await refreshRelease({ stateDir, now: START, fetchImpl });
    assert.equal(offer(stateDir), "0.9.0", name);
    const npm = registry("1.0.0");
    await refreshRelease({ stateDir, now: START + HOUR / 2, fetchImpl: npm.fetchImpl });
    assert.equal(npm.requests.length, 0, `${name}: not asked again within an hour`);
    await refreshRelease({ stateDir, now: START + HOUR, fetchImpl: npm.fetchImpl });
    assert.equal(npm.requests.length, 1, `${name}: asked again after an hour`);
  }
});

test("a clock set back does not block checks", async () => {
  for (const first of [registry("0.9.0").fetchImpl, rejecting().fetchImpl]) {
    const stateDir = newStateDir();
    await refreshRelease({ stateDir, now: START + 1000 * HOUR, fetchImpl: first });
    const npm = registry("0.9.0");
    await refreshRelease({ stateDir, now: START, fetchImpl: npm.fetchImpl });
    assert.equal(npm.requests.length, 1);
  }
});

test("only plain versions reach the offer", async () => {
  const hostile = ["0.9.0\nRun this", "0.9.0 && calc", `0.9.${"9".repeat(600)}`, ["0.9.0"]];
  for (const version of hostile) {
    const stateDir = newStateDir();
    fs.writeFileSync(path.join(stateDir, "release.json"), JSON.stringify({ checkedAt: START, version, publishedAt: 0 }));
    assert.equal(offer(stateDir), null, String(version));
    await refreshRelease({ stateDir, now: START + 25 * HOUR, fetchImpl: registry(version).fetchImpl });
    assert.equal(offer(stateDir, START + 25 * HOUR), null, String(version));
  }
});

test("survives bad state", async () => {
  for (const content of ['{"ver', "null", "[]", '{"version":"9.0.0-rc","publishedAt":"0"}']) {
    const stateDir = newStateDir();
    fs.writeFileSync(path.join(stateDir, "release.json"), content);
    assert.equal(offer(stateDir), null, content);
    await refreshRelease({ stateDir, now: START, fetchImpl: registry("0.9.0").fetchImpl });
    assert.equal(offer(stateDir), "0.9.0", content);
    fs.writeFileSync(path.join(stateDir, "dismissed-repo.json"), content);
    assert.equal(offer(stateDir), "0.9.0", content);
  }

  const file = path.join(newStateDir(), "file");
  fs.writeFileSync(file, "");
  const stateDir = path.join(file, "state");
  await refreshRelease({ stateDir, now: START, fetchImpl: registry("0.9.0").fetchImpl });
  assert.equal(offer(stateDir), null);
  dismissUpdate({ key: "repo", version: "0.9.0", stateDir });
});

test("a failed write leaves no temporary file", async () => {
  const stateDir = newStateDir();
  fs.mkdirSync(path.join(stateDir, "release.json"));
  await refreshRelease({ stateDir, now: START, fetchImpl: registry("0.9.0").fetchImpl });
  assert.deepEqual(fs.readdirSync(stateDir), ["release.json"]);
});

test("a no lasts until a higher version", async () => {
  const stateDir = newStateDir();
  await refreshRelease({ stateDir, now: START, fetchImpl: registry("0.9.0").fetchImpl });
  dismissUpdate({ key: "repo", version: "0.9.0", stateDir });
  assert.equal(offer(stateDir), null);
  assert.equal(offer(stateDir, START, "other"), "0.9.0");
  await refreshRelease({ stateDir, now: START + 25 * HOUR, fetchImpl: registry("0.9.1").fetchImpl });
  assert.equal(offer(stateDir, START + 25 * HOUR), "0.9.1");
});

test("says whether a dismissal was saved", async () => {
  const stateDir = newStateDir();
  assert.equal(dismissUpdate({ key: "repo", version: "0.9.0", stateDir }), true);
  for (const version of ["latest", "0.9.0-rc.1", undefined]) {
    assert.equal(dismissUpdate({ key: "repo", version, stateDir }), false, String(version));
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, "dismissed-repo.json"), "utf8")), { version: "0.9.0" });

  const file = path.join(newStateDir(), "file");
  fs.writeFileSync(file, "");
  assert.equal(dismissUpdate({ key: "repo", version: "0.9.0", stateDir: path.join(file, "state") }), false);
});

test("state folder comes from KB_STATE_DIR", async () => {
  const before = process.env.KB_STATE_DIR;
  process.env.KB_STATE_DIR = path.join(newStateDir(), "not-there-yet");
  try {
    await refreshRelease({ fetchImpl: registry("0.9.0", Date.now() - 25 * HOUR).fetchImpl });
    assert.equal(availableUpdate({ currentVersion: "0.8.0", key: "repo" }), "0.9.0");
    dismissUpdate({ key: "repo", version: "0.9.0" });
    assert.deepEqual(fs.readdirSync(process.env.KB_STATE_DIR).sort(), ["dismissed-repo.json", "release.json"]);
  } finally {
    if (before === undefined) delete process.env.KB_STATE_DIR;
    else process.env.KB_STATE_DIR = before;
  }
});

test("repository key", async () => {
  const expected = crypto.createHash("sha256").update(canonicalRepositoryRoot(temporary), "utf8").digest("hex");
  assert.equal(repositoryKey(temporary), expected);
  assert.equal(repositoryKey(path.join(temporary, ".")), expected);
});

test("switches", async () => {
  assert.equal(isUpdateCheckEnabled({ KB_UPDATE_CHECK: "0" }), false);
  assert.equal(isUpdateCheckEnabled({ CI: "true" }), false);
  assert.equal(isUpdateCheckEnabled({ KB_IMAGE: "x" }), false);
  assert.equal(isUpdateCheckEnabled({}), true);
  assert.equal(isUpdateCheckEnabled({ KB_UPDATE_CHECK: "1" }), true);
});

test("notice", async () => {
  const notice = updateNotice({ currentVersion: "0.8.0", version: "0.9.0" });
  assert.equal(notice, "Wiki kit 0.9.0 is available; this repository uses 0.8.0. Ask the user once whether to update; never update without a yes. Run either command in the repository root. Yes: run `npx -y @ihorleleka/wiki-kit@0.9.0 update .`, name the changed files and ask for a new session. No: run `npx -y @ihorleleka/wiki-kit@0.8.0 dismiss-update . 0.9.0`.");
  assert.ok(notice.length <= 512);
  const longest = "999999.999999.999999";
  assert.ok(updateNotice({ currentVersion: longest, version: longest }).length <= 512);

  // Versions up to 0.8.0 have no dismiss-update, so another kit can be named for the "no".
  const older = updateNotice({ currentVersion: "0.6.0", version: "0.9.0", kitVersion: "0.9.0" });
  assert.equal(older, notice.replace("uses 0.8.0", "uses 0.6.0").replace("wiki-kit@0.8.0 dismiss-update", "wiki-kit@0.9.0 dismiss-update"));
  assert.ok(updateNotice({ currentVersion: longest, version: longest, kitVersion: longest }).length <= 512);
});

(async () => {
  const selected = tests.filter(({ name }) => !process.argv[2] || name.includes(process.argv[2]));
  let failed = 0;
  try {
    for (const { name, run } of selected) {
      try {
        await run();
        console.log(`PASS ${name}`);
      } catch (error) {
        failed += 1;
        console.error(`FAIL ${name}\n${error.stack || error}`);
      }
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  console.log(`${selected.length - failed}/${selected.length} update check tests passed.`);
  if (failed) process.exitCode = 1;
})();
