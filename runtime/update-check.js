const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { canonicalRepositoryRoot } = require("./wiki-manager-contract");

// Finds out whether a newer wiki-kit exists. The answer is kept per user, so a
// session start only reads files. The notice is shown to an AI agent: nothing
// but a plain X.Y.Z from the registry or a state file may reach it, and no
// failure here may reach the caller.

const REGISTRY_URL = "https://registry.npmjs.org/@ihorleleka%2Fwiki-kit";
const REQUEST_TIMEOUT_MS = 5000;
const HOUR_MS = 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 24 * HOUR_MS;
const RETRY_INTERVAL_MS = HOUR_MS;
// Time for the Docker image to be published, and to withdraw a bad release.
const MINIMUM_AGE_MS = 24 * HOUR_MS;
// Somebody who comes back after weeks first gets a fresh answer.
const MAXIMUM_ANSWER_AGE_MS = 7 * 24 * HOUR_MS;

function isUpdateCheckEnabled(env = process.env) {
  return env.KB_UPDATE_CHECK !== "0" && !env.CI && !env.KB_IMAGE;
}

// The length limit keeps the notice within 512 characters.
function parseVersion(input) {
  if (typeof input !== "string") return null;
  const match = input.match(/^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/);
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return Math.sign(left[index] - right[index]);
  }
  return 0;
}

function resolveStateDir(stateDir) {
  return stateDir || process.env.KB_STATE_DIR || path.join(os.homedir(), ".wiki-kit");
}

function readState(stateDir, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(resolveStateDir(stateDir), name), "utf8")) || {};
  } catch {
    return {};
  }
}

// Sessions write at the same time, so a file is replaced in one step.
function writeState(stateDir, name, value) {
  let temporary;
  try {
    const directory = resolveStateDir(stateDir);
    fs.mkdirSync(directory, { recursive: true });
    temporary = path.join(directory, `${name}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    fs.writeFileSync(temporary, JSON.stringify(value));
    fs.renameSync(temporary, path.join(directory, name));
    return true;
  } catch {
    // Without a writable state folder there is simply nothing to remember.
    try {
      if (temporary) fs.rmSync(temporary, { force: true });
    } catch {
      // The temporary file was never created.
    }
    return false;
  }
}

// A time in the future means the clock was set back; it does not count.
function isWithin(time, now, interval) {
  return Number.isFinite(time) && now >= time && now - time < interval;
}

// npm has to name a version again once it is old enough: until then it can be withdrawn.
function isConfirmed({ checkedAt, publishedAt }) {
  return checkedAt - publishedAt >= MINIMUM_AGE_MS;
}

function needsConfirmation(release, now) {
  return !isConfirmed(release) && isConfirmed({ ...release, checkedAt: now });
}

async function refreshRelease({ stateDir, now = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  try {
    const known = readState(stateDir, "release.json");
    if (isWithin(known.failedAt, now, RETRY_INTERVAL_MS)) return;
    if (isWithin(known.checkedAt, now, CHECK_INTERVAL_MS) && !needsConfirmation(known, now)) return;
    let release;
    try {
      const response = await fetchImpl(REGISTRY_URL, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw new Error("registry request failed");
      const body = await response.json();
      const latest = body["dist-tags"].latest;
      const publishedAt = Date.parse(body.time[latest]);
      if (typeof latest !== "string" || !Number.isFinite(publishedAt)) throw new Error("unexpected registry reply");
      release = { checkedAt: now, failedAt: null, version: parseVersion(latest) ? latest : null, publishedAt };
    } catch {
      // Read again: another session may have succeeded in the meantime.
      release = { ...readState(stateDir, "release.json"), failedAt: now };
    }
    writeState(stateDir, "release.json", release);
  } catch {
    // The check is optional.
  }
}

function isDismissed({ key, version, stateDir }) {
  const order = compareVersions(version, readState(stateDir, `dismissed-${key}.json`).version);
  return order !== null && order <= 0;
}

function availableUpdate({ currentVersion, key, stateDir, now = Date.now() }) {
  const release = readState(stateDir, "release.json");
  const { version, checkedAt, publishedAt } = release;
  if (compareVersions(version, currentVersion) !== 1) return null;
  if (!isWithin(checkedAt, now, MAXIMUM_ANSWER_AGE_MS)) return null;
  if (!Number.isFinite(publishedAt) || !isConfirmed(release)) return null;
  return isDismissed({ key, version, stateDir }) ? null : version;
}

function dismissUpdate({ key, version, stateDir }) {
  return parseVersion(version) !== null && writeState(stateDir, `dismissed-${key}.json`, { version });
}

function repositoryKey(root) {
  return crypto.createHash("sha256").update(canonicalRepositoryRoot(root), "utf8").digest("hex");
}

// `kitVersion` runs the "no" command: versions up to 0.8.0 do not have it.
function updateNotice({ currentVersion, version, kitVersion = currentVersion }) {
  return `Wiki kit ${version} is available; this repository uses ${currentVersion}. Ask the user once whether to update; never update without a yes. Run either command in the repository root. Yes: run \`npx -y @ihorleleka/wiki-kit@${version} update .\`, name the changed files and ask for a new session. No: run \`npx -y @ihorleleka/wiki-kit@${kitVersion} dismiss-update . ${version}\`.`;
}

module.exports = {
  availableUpdate,
  compareVersions,
  dismissUpdate,
  isDismissed,
  isUpdateCheckEnabled,
  refreshRelease,
  repositoryKey,
  updateNotice,
};
