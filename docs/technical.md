# Local-Rag-Wiki technical reference

Details for maintainers and for diagnosing unusual setups. Day-to-day use is
covered in the [README](../README.md).

## What the installer writes

- `.agents/skills/wiki/` and `.claude/skills/wiki/`: the `wiki` skill, replaced on every
  update (Claude Code gets the three markdown files; others also get
  `agents/openai.yaml`). User-added skill directories are kept.
- No `AGENTS.md` or `CLAUDE.md` is shipped. Earlier versions added a managed
  section (between `<!-- BEGIN/END WIKI-KIT MANAGED WIKI POLICY -->`) to each;
  install and update remove exactly that text and delete the file if nothing else
  remains. Text outside the markers is never touched. Discovery relies on the
  skill's description and on the `instructions` the MCP server sends on connect.
- One MCP definition, `wiki-manager`, in `.mcp.json` (Claude Code, Copilot CLI, DSH)
  and `.vscode/mcp.json`: `npx -y @ihorleleka/wiki-kit@<version> mcp`. `wiki-kit mcp`
  starts the runner shipped inside the npm package, with the repository as its
  working directory. Existing `opencode.jsonc` and `.codex/config.toml` entries are
  refreshed to the same command; they are not created by the slim installer (APM
  writes them, and Cursor/Gemini too). Unrelated servers and comments are preserved.
- `env.MCP_TIMEOUT=150000` in `.claude/settings.json` (only when unset), and the
  VS Code `chat.mcp.autostart` setting.
  `.claude/settings.local.json` stays user-owned; older installs may have an
  obsolete `mcpServers.wiki-manager` entry there that you can remove yourself.
  No MCP approvals or tool permissions are granted.
- `wiki/` is created by the runner when the container first starts (it is the
  container's bind mount), not by the installer.
- Files from versions before 0.5 are removed on update: `.agents/` runner,
  contract, manifest, update wrappers, marker, integrations and plugins;
  `.dsh/` fork and `mcp.servers.yml`; and the managed `.gitattributes` block.

`--skip-root` installs only the skill. `--skip-docker` (or
`WIKI_KIT_SKIP_DOCKER=1`) skips image pull and container start.

During `install` and `update` the installer pulls the pinned image, replaces a
repository container running an older image, removes the superseded image tag
unless another repository still uses it, and starts the container so the
one-time embedding-model download (~80 MB) happens then.

## Runner and container

- One container per repository. Container and KB volume names include a hash of
  the canonical repository path, so equally named folders stay isolated; the
  `hf-cache` model volume is shared. `KB_CONTAINER_NAME`, `KB_VOLUME`, and
  `HF_CACHE_VOLUME` override the names (set `KB_VOLUME=<old-name>-kb-data` to
  reuse an index from an older basename-only install).
- Moving or re-cloning a repository changes the container name. The old
  container keeps running; remove it with `docker rm -f <name>` and its volume
  with `docker volume rm <name>-kb-data`.
- Git worktrees are separate checkouts and get their own container when a client
  session starts inside them. A session started in the main checkout indexes the
  main checkout only.
- The container outlives individual clients; concurrent clients attach to the
  same healthy container, and stale or stopped containers are recovered on the
  next start. It uses Docker's default restart policy unless `--keep-warm` or
  `KB_RESTART_POLICY` is set.
- The endpoint binds to `127.0.0.1` because it has no authentication and exposes
  write tools. Network exposure needs both `KB_BIND_ADDRESS` and
  `KB_ALLOW_NETWORK_EXPOSURE=1`, behind your own access control.
- The runner pins an image digest. `KB_IMAGE` overrides it and is reported as an
  override by `status`.

### Startup

Clients such as Claude Code give an MCP server 30 seconds to start by default.
The runner answers `initialize`, `ping`, `tools/list` and
`resources/templates/list` immediately from `wiki-manager-manifest.js` (which
`kb-service/tests/test_manifest_parity.py` keeps equal to what the service
serves) and starts or attaches the container in the background. Tool calls,
`resources/list` and `resources/read` queue until the container is healthy; a call still
waiting after `KB_WARMUP_TIMEOUT_MS` (default 100 s) returns a "warming up" error
with the recovery command, and the next call retries a failed start. The
background start waits up to 120 s for a cold container. `KB_LAZY_INIT=0`
restores blocking startup. Lifecycle commands (`KB_LIFECYCLE_COMMAND`) and
`KB_ATTACH_ONLY=1` always block so their exit code reports the result.

Generated client timeouts: Codex gets 150 s startup and 120 s tool calls,
OpenCode a 150 s discovery timeout, Claude Code `MCP_TIMEOUT=150000`.

### Long-running sessions

The service may expire idle MCP sessions while staying healthy. The runner renews
a missing session on HTTP 404 and retries the rejected request once. Other HTTP
and transport failures return errors with the caller's request ID. A 30-second
HTTP deadline bounds stalled SSE responses. Network failures and timeouts are not
retried, because a write may already have executed.

### Crash-dump protection

Since 0.2.5 the Linux service disables core dumps before loading native
dependencies (including under WSL's piped crash collector) and refuses to start
if it cannot; containers also run with `--ulimit core=0:0`. Ptrace attachment to
the service process is disabled. This limits dump disk growth; it does not fix
native crashes or limit RAM. Custom image commands that bypass
`python -m kb_service` bypass this protection.

## Health signals

The schema report and search packets carry trust signals. They are designed to
be rare enough to mean something:

| Signal | Raised when |
|---|---|
| `packet_not_compiled` (error) | A note has no recognizable frontmatter or sections. |
| `missing_required_section`, `missing_last_verified` (error) | Shape is incomplete. Pending notes are exempt from `last_verified`. |
| `stale_verification` (warning) | A `rule` or `decision` note is older than `KB_STALENESS_DAYS` (90). Kinds come from `KB_STALENESS_KINDS` (`rule,decision`). |
| `pending_overdue` (warning) | A pending note's `captured` date is older than `KB_PENDING_MAX_DAYS` (7). |
| `changed_evidence_anchors` (info) | Anchored files changed since the last indexing. An audit hint; it does not set `verification_required`. |

Directory and glob evidence anchors change only when files appear or disappear,
not on content edits. File anchors compare Git blob identities with normalized
line endings, so staging, committing, or CRLF checkouts are not reported as
changes. `wiki-kit schema-report` exits non-zero only for errors.

## DeepSeek Harness bundle

Supported DSH range: `>=0.3.0-rc.1 <0.4.0-0`.

- It reads the `wiki-manager` entry of the workspace `.mcp.json`, accepts only the
  `npx -y @ihorleleka/wiki-kit[@version] mcp` launcher, resolves `npx` through
  DSH's subprocess service (never `process.execPath`, which is Electron in DSH
  Desktop), and mounts the upstream `@deepseek-ai/dsh-mcp-client` through
  `agent.ctx` with startup failures non-fatal and reconnects enabled. Tools register as
  `mcp__wiki-manager__*` on that agent's scope only. DSH core does not load this
  file itself; do not add a second global MCP client for the same server.
- While Docker is starting, the session stays usable and the bridge retries in
  the background.

Automatic recall runs once per turn, only for a direct user message. It does one
abstract search and injects up to three results (at most 900 characters) that
score at least 0.5, share terms or an identifier with the prompt, and are
active, complete, current, evidence-backed, and not marked for verification.
Pending, historical, and unknown-trust results are never injected. The injection
expires when the turn ends. Prefix a prompt with `$wiki ` to search
unconditionally. The bundle never captures prompt history.

When updating DSH-related libraries, follow the supported runtime's peer ranges
(DSH 0.3.0-rc.1 requires Cordis `~4.2.0` and Schemastery `~3.20.0`) rather than
npm `latest`, and verify the scoped bridge.

## Service

See [kb-service/README.md](../kb-service/README.md) for tools, the write model,
runtime settings, and the service test suites.

## Development

Repository layout: `skills/` (APM-installable skills; `apm.yml` at the root, which
also declares the `wiki-manager` MCP entry), `runtime/` (the runner, contract and
manifest, run by `wiki-kit mcp`), `bin/` (installer CLI), `packages/dsh-local-rag-wiki/`
(DSH bundle), `kb-service/` (container service). Keep `apm.yml` `version` and its
`npx` pin equal to `package.json`; `npm test` checks it.

Releases: pushing an `X.Y.Z` tag runs the Docker release and `npm-publish.yml`,
which publishes `@ihorleleka/wiki-kit` through npm trusted publishing (no stored token; see the workflow header for the one-time npm setup).
Configs pin that exact version, so publish before announcing a release.

```bash
npm ci
npm test                      # installer, DSH bridge, HTTP bridge (no Docker)
python -m unittest discover -s kb-service/tests -p 'test_*.py'   # Python 3.11+, no Docker or models
npm run verify:runner         # needs Docker; exercises container lifecycle
```

CI runs the Python suite on 3.11 and 3.14. The installer and service share one
Git tag (`X.Y.Z` or `vX.Y.Z`); see
[docker-release.yml](../.github/workflows/docker-release.yml) and
[npm-publish.yml](../.github/workflows/npm-publish.yml).
