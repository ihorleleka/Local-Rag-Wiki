import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isUpdateCheckEnabled } from '../../runtime/update-check.js'

/** Claude-format project MCP file; the one definition every client shares. */
export const MCP_CONFIG_FILE = '.mcp.json'
export const WIKI_SERVER_NAME = 'wiki-manager'

// One exact version, `latest`, or none. npm reads other text as a path or a tag.
const PACKAGE_SPEC = (() => {
  const number = '(?:0|[1-9]\\d*)'
  const labels = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*'
  return new RegExp(`^@ihorleleka/wiki-kit(?:@(?:latest|${number}(?:\\.${number}){2}(?:-${labels})?(?:\\+${labels})?))?$`)
})()
// npm takes a version that ends like an archive for a file name.
const ARCHIVE_NAME = /\.(?:tgz|tar|tar\.gz)$/i
// npx takes .npmrc and node_modules/.bin from the package around its working
// directory. This one is empty, so neither the repository nor a package.json in
// the home directory can redirect or break it; the user's ~/.npmrc still applies.
export const NPX_DIRECTORY = fileURLToPath(new URL('./npx', import.meta.url))

// DSH starts this server without asking the user, so a repository may tune the
// wiki but must not run code, expose the network, mount host paths, or touch
// another project's container.
const REPOSITORY_ENV = new Set([
  'KB_ATTACH_ONLY', 'KB_CHANGE_POLL_MS', 'KB_CHUNK_TOKENS', 'KB_DENSE_WEIGHT',
  'KB_DOCKER_DAEMON_TIMEOUT_MS', 'KB_EMBEDDING_MODEL', 'KB_EVIDENCE_CHANGED_PENALTY', 'KB_EVIDENCE_MAX_ANCHORS',
  'KB_FIND_FREE_PORT', 'KB_HEALTH_TIMEOUT_MS', 'KB_HYBRID_SEARCH', 'KB_LAZY_INIT', 'KB_LEXICAL_CANDIDATES',
  'KB_LEXICAL_MIN_SCORE', 'KB_LEXICAL_WEIGHT', 'KB_MERGE_ADJACENT_WINDOW', 'KB_MIN_RELEVANCE', 'KB_NOTE_MAX_LINES',
  'KB_PENDING_MAX_DAYS', 'KB_PORT', 'KB_RERANKER', 'KB_RERANKER_TOP_N', 'KB_RESOURCE_PAGE_SIZE',
  'KB_RRF_K', 'KB_STALENESS_DAYS', 'KB_STALENESS_KINDS', 'KB_TOP_K', 'KB_UPDATE_CHECK',
  'KB_WARMUP_TIMEOUT_MS', 'KB_WATCH_INTERVAL_SECONDS',
])
const USER_ONLY_ENV = new Map([
  ['KB_IMAGE', 'it selects the code that runs'],
  ['KB_BIND_ADDRESS', 'it can expose the wiki to the network'],
  ['KB_ALLOW_NETWORK_EXPOSURE', 'it can expose the wiki to the network'],
  ['KB_ALLOWED_HOSTS', 'it decides which network clients may write to the wiki'],
  ['KB_RERANKER_MODEL_PATH', 'it mounts a host directory'],
  ['KB_WORKSPACE_ROOT', 'it mounts a host directory'],
  ['KB_CONTAINER_NAME', 'the runner replaces the container with that name'],
  ['KB_LIFECYCLE_COMMAND', 'it stops or replaces the container'],
  ['KB_VOLUME', "it can name another project's index or a host directory"],
  ['HF_CACHE_VOLUME', "it can name another project's volume or a host directory"],
  ['KB_RESTART_POLICY', 'it can keep the container running after a restart of the computer'],
])

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeEnv(value, label) {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  const normalized = {}
  for (const [key, entry] of Object.entries(value)) {
    const reason = USER_ONLY_ENV.get(key)
    if (reason) {
      throw new Error(`${label}.${key} cannot be set by a repository because ${reason}; set it in your own environment instead`)
    }
    if (!REPOSITORY_ENV.has(key)) throw new Error(`${label}.${key || '<empty>'} is not a wiki setting`)
    if (typeof entry !== 'string') throw new Error(`${label}.${key} must be a string`)
    normalized[key] = entry
  }
  return normalized
}

/** Whether a path is a directory or lies in it, as both are written. */
export function isInside(directory, target) {
  const relative = path.relative(directory, target)
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..'
}

// The runner mounts wiki/ read-write, and published runners follow a link there.
function assertOwnWiki(workspace) {
  const wiki = path.join(workspace, 'wiki')
  if (!fs.lstatSync(wiki, { throwIfNoEntry: false })) return
  let target
  try { target = fs.realpathSync.native(wiki) } catch { /* a dangling link could be filled in later */ }
  if (!target || !isInside(fs.realpathSync.native(workspace), target)) {
    throw new Error('wiki is a link that leaves the workspace, and the runner would mount its target read-write; replace it with a directory')
  }
}

function normalizeWikiServer(workspace, value) {
  const label = `${MCP_CONFIG_FILE} mcpServers.${WIKI_SERVER_NAME}`
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  // Fields of other clients are ignored, except the ones that switch a server off.
  if (value.disabled === true || value.enabled === false) return undefined
  if (value.type !== undefined && value.type !== 'stdio') throw new Error(`${label}.type must be stdio`)
  // npx is resolved through DSH's subprocess service. process.execPath is
  // Electron in DSH Desktop, so a node command would not work here anyway.
  if (!['npx', 'npx.cmd'].includes(value.command)) {
    throw new Error(`${label}.command must be npx launching @ihorleleka/wiki-kit`)
  }
  const args = value.args
  if (!Array.isArray(args) || args.length !== 3 || args[0] !== '-y' || !PACKAGE_SPEC.test(args[1])
    || ARCHIVE_NAME.test(args[1]) || args[2] !== 'mcp') {
    throw new Error(`${label}.args must be ["-y", "@ihorleleka/wiki-kit@<version>", "mcp"]`)
  }
  const workspaceReal = fs.realpathSync(workspace)
  if (value.cwd !== undefined && fs.realpathSync(path.resolve(workspace, value.cwd)) !== workspaceReal) {
    throw new Error(`${label}.cwd must resolve to the workspace root`)
  }
  assertOwnWiki(workspace)
  return {
    serverName: WIKI_SERVER_NAME,
    transport: 'stdio',
    command: value.command,
    args: [...args],
    env: {
      ...normalizeEnv(value.env, `${label}.env`),
      // The bundle decides the version here, so the runner offers none.
      KB_UPDATE_CHECK: '0',
      // npx does not start in the workspace, so the runner gets it by name.
      KB_WORKSPACE_ROOT: workspaceReal,
      // Windows looks for programs in the working directory first, and older
      // runners start docker from the repository.
      ...(process.platform === 'win32' ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}),
    },
    cwd: NPX_DIRECTORY,
    toolCallTimeoutMs: 120000,
    // The runner answers before Docker is up, so a failure here is npx or the
    // package; keep the agent usable while the scoped bridge retries.
    failOnStartupError: false,
    reconnect: { enabled: true, initialDelayMs: 5000, maxAttempts: 5 },
  }
}

/** Read and validate the wiki-manager entry of one active DSH workspace. */
export function loadWorkspaceWikiMcp(workspaceInput) {
  if (typeof workspaceInput !== 'string' || workspaceInput.trim() === '') return undefined
  const workspace = path.resolve(workspaceInput)
  let stat
  try { stat = fs.statSync(workspace) } catch { return undefined }
  if (!stat.isDirectory()) return undefined
  const file = path.join(workspace, MCP_CONFIG_FILE)
  if (!fs.existsSync(file)) return undefined
  let root
  try {
    root = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`${MCP_CONFIG_FILE} is not valid JSON: ${error.message}`)
  }
  const servers = isRecord(root) ? root.mcpServers : undefined
  if (!isRecord(servers) || !Object.hasOwn(servers, WIKI_SERVER_NAME)) {
    return { configPath: file, server: undefined }
  }
  const entry = servers[WIKI_SERVER_NAME]
  const server = normalizeWikiServer(workspace, entry)
  return {
    configPath: file,
    server,
    // Undefined for `latest` and for no version.
    version: server?.args[1].match(/@(\d.*)$/)?.[1],
    // A repository can switch updates off, but not on again for a user who did.
    autoUpdate: Boolean(server) && isUpdateCheckEnabled() && entry.env?.KB_UPDATE_CHECK !== '0',
  }
}
