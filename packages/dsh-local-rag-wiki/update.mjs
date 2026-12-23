import path from 'node:path'
import { isLockUnreadable } from '../../runtime/apm-install.js'
import { compareVersions, repositoryKey } from '../../runtime/update-check.js'
import { limits } from './limits.mjs'
import { loadWorkspaceWikiMcp, NPX_DIRECTORY } from './workspace-mcp.mjs'

// Brings a repository on an older wiki-kit to the bundle's version. DSH does this
// without asking, so the repository decides nothing but whether it happens.

const OUTPUT_BYTES = 4096
const LOGGED_CHARS = 500
const GRACE_MS = 5000

const running = new Map()
const failed = new Set()
const notes = new Map()

// Windows starts npx.cmd only through cmd.exe. `args` must be constants or a checked
// version. The path of npx comes from a variable, because cmd.exe would take
// characters like & in it for its own.
function npxCall(command, args) {
  if (process.platform !== 'win32') return { argv: [command, ...args] }
  const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  return { argv: [cmd, '/d', '/c', '%WIKI_KIT_NPX%', ...args], env: { WIKI_KIT_NPX: `"${command}"` } }
}

/** The end of a text from outside as one line that is safe to log. */
function logged(text) {
  return text.replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(-LOGGED_CHARS)
}

/** Run the update and return why it failed, or undefined. */
async function runUpdate({ subprocess, command, workspace, discovered, bundleVersion }) {
  const { argv, env } = npxCall(command, ['-y', `@ihorleleka/wiki-kit@${bundleVersion}`, 'update', '--unattended'])
  const signal = AbortSignal.timeout(limits.updateBudgetMs)
  const child = subprocess.spawn({
    argv,
    cwd: NPX_DIRECTORY,
    env: { ...discovered.server.env, ...env },
    stdio: { stdin: 'ignore', stdout: { maxBytes: OUTPUT_BYTES }, stderr: { maxBytes: OUTPUT_BYTES } },
    graceMs: GRACE_MS,
    signal,
  })
  let exitCode
  let stopped
  try {
    exitCode = (await child.done).exitCode
    if (signal.aborted && exitCode !== 0) stopped = `it took longer than ${limits.updateBudgetMs / 1000} s and was stopped`
  } catch (error) {
    stopped = logged(String(error.message))
    child.terminate()
  }
  if (stopped !== undefined) {
    // The provider ends the whole process tree; the wiki should not start beside it.
    const ended = await child.waitForExit(AbortSignal.timeout(2 * GRACE_MS)).catch(() => false)
    return ended ? stopped : `${stopped}; some of its processes may still be running`
  }
  if (exitCode !== 0) {
    const { stdout, stderr } = child.collected
    return `it ended with exit code ${exitCode}: ${logged(`${stdout.readFrom(0).text}\n${stderr.readFrom(0).text}`)}`
  }
  if (loadWorkspaceWikiMcp(workspace)?.version !== bundleVersion) return 'it reported success, but .mcp.json does not name the new version'
  return undefined
}

// The container step comes last, so an update that failed there has done its files.
function namesVersion(workspace, version) {
  try { return loadWorkspaceWikiMcp(workspace)?.version === version } catch { return false }
}

/**
 * Update an older repository, once at a time for all agents. After a failure it is
 * left alone until DSH restarts. The caller has to read the configuration again,
 * whatever the result.
 */
export function updateWorkspace({ subprocess, command, workspace, bundleVersion }) {
  const key = repositoryKey(workspace)
  // Asked first: a running update may have changed the version already.
  if (running.has(key)) return running.get(key)
  // Read here and not by the caller: another agent's update may have ended since then.
  const discovered = loadWorkspaceWikiMcp(workspace)
  if (!discovered?.autoUpdate || compareVersions(discovered.version, bundleVersion) !== -1 || isLockUnreadable(workspace)) {
    return Promise.resolve('current')
  }
  if (failed.has(key)) return Promise.resolve('failed')
  const update = runUpdate({ subprocess, command, workspace, discovered, bundleVersion })
    .catch(error => logged(String(error.message)))
    .then(problem => {
      if (problem === undefined || namesVersion(workspace, bundleVersion)) {
        if (problem !== undefined) {
          console.warn(`[local-rag-wiki] updated the files of the wiki in ${workspace} from ${discovered.version} to ${bundleVersion}, but the container step did not finish: ${problem}. The wiki starts anyway.`)
        }
        notes.set(key, `DSH updated the wiki of this repository from wiki-kit ${discovered.version} to ${bundleVersion}. Tell the user once which version the repository uses now and that there are changed files to commit; do not commit them unasked.`)
        return 'updated'
      }
      failed.add(key)
      console.warn(`[local-rag-wiki] could not update the wiki of ${workspace} from ${discovered.version} to ${bundleVersion}: ${problem}. The wiki starts anyway; the update is tried again after a restart of DSH.`)
      return 'failed'
    })
    .finally(() => running.delete(key))
  running.set(key, update)
  return update
}

/** What the agent should tell the user after an update; returned once. */
export function takeUpdateNote(workspace) {
  const key = repositoryKey(workspace)
  const note = notes.get(key)
  notes.delete(key)
  return note
}

/** Keep a note that was taken but not delivered, unless there is a newer one. */
export function returnUpdateNote(workspace, note) {
  const key = repositoryKey(workspace)
  if (!notes.has(key)) notes.set(key, note)
}
