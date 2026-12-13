import fs from 'node:fs'
import path from 'node:path'

/** Claude-format project MCP file; the one definition every client shares. */
export const MCP_CONFIG_FILE = '.mcp.json'
export const WIKI_SERVER_NAME = 'wiki-manager'

const PACKAGE_SPEC = /^@ihorleleka\/wiki-kit(?:@[A-Za-z0-9._+-]+)?$/
const SERVER_FIELDS = new Set(['type', 'command', 'args', 'env', 'cwd'])

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeEnv(value, label) {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  const normalized = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!key || typeof entry !== 'string') throw new Error(`${label}.${key || '<empty>'} must be a string`)
    normalized[key] = entry
  }
  return normalized
}

function normalizeWikiServer(workspace, value) {
  const label = `${MCP_CONFIG_FILE} mcpServers.${WIKI_SERVER_NAME}`
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  for (const field of Object.keys(value)) {
    if (!SERVER_FIELDS.has(field)) throw new Error(`${label}.${field} is not supported`)
  }
  if (value.type !== undefined && value.type !== 'stdio') throw new Error(`${label}.type must be stdio`)
  // npx is resolved through DSH's subprocess service. process.execPath is
  // Electron in DSH Desktop, so a node command would not work here anyway.
  if (!['npx', 'npx.cmd'].includes(value.command)) {
    throw new Error(`${label}.command must be npx launching @ihorleleka/wiki-kit`)
  }
  const args = value.args
  if (!Array.isArray(args) || args.length !== 3 || args[0] !== '-y' || !PACKAGE_SPEC.test(args[1]) || args[2] !== 'mcp') {
    throw new Error(`${label}.args must be ["-y", "@ihorleleka/wiki-kit@<version>", "mcp"]`)
  }
  const workspaceReal = fs.realpathSync(workspace)
  if (value.cwd !== undefined && fs.realpathSync(path.resolve(workspace, value.cwd)) !== workspaceReal) {
    throw new Error(`${label}.cwd must resolve to the workspace root`)
  }
  return {
    serverName: WIKI_SERVER_NAME,
    transport: 'stdio',
    command: value.command,
    args: [...args],
    env: normalizeEnv(value.env, `${label}.env`),
    cwd: workspaceReal,
    toolCallTimeoutMs: 120000,
    // Keep the agent usable while Docker Desktop starts; the scoped bridge
    // retries and registers the wiki tools when the daemon becomes reachable.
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
    root = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${MCP_CONFIG_FILE} is not valid JSON: ${error.message}`)
  }
  const servers = isRecord(root) ? root.mcpServers : undefined
  if (!isRecord(servers) || !Object.hasOwn(servers, WIKI_SERVER_NAME)) {
    return { configPath: file, server: undefined }
  }
  return { configPath: file, server: normalizeWikiServer(workspace, servers[WIKI_SERVER_NAME]) }
}
