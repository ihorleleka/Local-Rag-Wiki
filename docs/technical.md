# Local-Rag-Wiki technical reference

Details for maintainers and for diagnosing unusual setups. Day-to-day use is
covered in the [README](../README.md); the service's tools, resources and
settings are in [kb-service](../kb-service/README.md).

## What the installer writes

- `.agents/skills/wiki/` and `.claude/skills/wiki/`: the `wiki` skill. Its own files
  are replaced on every update (Claude Code gets the three markdown files; others also
  get `agents/openai.yaml`); files you added stay.
- One MCP definition, `wiki-manager`, in `.mcp.json` (Claude Code, VS Code's Copilot
  agent, Copilot CLI, DSH) and `.vscode/mcp.json` (VS Code's older Local mode):
  `npx -y @ihorleleka/wiki-kit@<version> mcp`, which starts the runner shipped in the
  npm package.
- `env.MCP_TIMEOUT=150000` in `.claude/settings.json` and `chat.mcp.autostart` in
  `.vscode/settings.json`, each only when unset. Earlier versions also turned on
  `chat.mcp.discovery.enabled`; it is no longer written, and you can remove it.
- `wiki/` is not created by the installer but by the runner, when the container first
  starts.

Existing Codex (`.codex/config.toml`) and OpenCode (`opencode.json`, `opencode.jsonc`)
entries are updated; missing ones are not created. Without APM, `install` and `update`
print the entry to add. APM writes entries for its own targets, without the start timeouts
below, and `update` leaves them [to APM](#repositories-installed-through-apm).

In an existing entry only the launch command changes, and missing timeouts (Codex,
OpenCode) or `type` and `cwd` (VS Code) are added. Environment, approvals, chosen
timeouts, comments and formatting stay, and no approval or tool permission is ever
granted. An entry that uses a `url` is left alone; `install` warns and `doctor` fails.

Without APM, `install` and `update` change everything or nothing. They stop, name the file
and leave the repository as it was when:

- a config cannot be parsed or is read-only, or a file is locked;
- the `wiki` skill folder holds a skill of your own: rename its folder;
- a skill folder is a link that leads outside the repository.

Update also removes what versions before 0.5 installed: runner copies, wrappers and
integrations under `.agents/`, the `.dsh/` fork, and the managed blocks in
`.gitattributes`, `AGENTS.md` and `CLAUDE.md`. Files are recognised by their content;
one that only has such a name is kept and listed. `AGENTS.md` is not needed: agents find
the skill by its description and by the `instructions` the MCP server sends.

`--skip-root` installs only the skill. `--skip-docker` (or `WIKI_KIT_SKIP_DOCKER=1`)
skips the Docker part, which otherwise pulls the image, replaces a repository container
running another image (keeping its restart policy), removes the superseded image tag
unless it is still in use, and starts the container.

`doctor` passes when at least one client has a current entry.

## Updates

At a session start the runner asks `registry.npmjs.org` for the package
`@ihorleleka/wiki-kit`, in the background: once in 24 hours per user, and after a failure
again after an hour at the earliest. The request contains nothing about you or the
repository. Its answer is used from the next session on, for at most 7 days. Failures are
silent.

A version is offered when npm tags it `latest`, it is a plain `X.Y.Z`, newer than the
running one, and npm still named it at least 24 hours after it was published. That leaves
time for the Docker image to appear and for a bad release to be withdrawn. A version that
was too young at the last check is therefore checked again as soon as it is old enough.

The agent gets the offer at the start of the server's `instructions` and once more at the
end of the first successful tool result, with a command for each answer, to be run in the
repository root:

- yes: `npx -y @ihorleleka/wiki-kit@<new> update .`
- no: `npx -y @ihorleleka/wiki-kit@<current> dismiss-update . <new>`. This checkout then
  gets no offer, for this user, until a version higher than `<new>` is out.

`KB_UPDATE_CHECK=0` turns the check and the offer off. They are also off when `CI`,
`KB_IMAGE` or `KB_ATTACH_ONLY=1` is set. Versions up to 0.8.0 have no check; see the
[README](../README.md#updates).

### Going back to an older version

`update .` and `install .` stop without changes when a client config names a plain `X.Y.Z`
version newer than the kit that runs, so a late yes to an old offer cannot undo a later
update. To go back on purpose:

- to 0.10.0 or newer: `npx -y @ihorleleka/wiki-kit@<version> update . --allow-downgrade`;
- to 0.9.0 or older: the same command without the option. Those versions do not know it, and
  lower a repository without asking;
- with APM: set the older version where it is decided, in `apm.yml` (then `apm install`), in
  the `.agentbundle.yaml` (then `agent-bundler apply`) or in the package that brings the wiki in.

### Repositories installed through APM

APM keeps hashes of the files it wrote, so only APM may change them. If `apm.lock.yaml`
lists `ihorleleka/local-rag-wiki`, which is also so after Agent Bundler, `update .` writes
no files itself. It runs APM through `npx -y @ihorleleka/agent-bundler@latest apm`:

- with an exact version in `apm.yml`: `install ihorleleka/Local-Rag-Wiki#<version>`;
- otherwise: `update ihorleleka/Local-Rag-Wiki --yes`. This can bring a version newer than
  the one you asked for; the output then names the `restart` command for the container.

Afterwards it checks the lock and the client configs. It fails if the lock or all of the
configs still name an older version; APM may have changed files by then. If only some
configs do, it warns and names them: change the version there, or remove the entry if you
do not use that client.

It stops before any change when:

- another APM package brings the wiki in: update that package;
- an `.agentbundle.yaml` in the repository or a folder above sets the version: change it
  there and run `agent-bundler apply` in that folder;
- `apm.yml`, the lock or a client config names a newer version: use that version;
- a client config cannot be parsed;
- `apm.lock.yaml` cannot be read, is larger than 4 MB or has merge conflicts: repair it, for example by
  finishing the merge, or remove it and run `apm install` before you update. Without the
  lock, `update .` would write APM's files itself;
- the command is `install`, or `--skip-root` is set.

If APM already installed this version, only the container is replaced.

### Unattended updates

`wiki-kit update --unattended` is for programs that update without asking, such as the
[DSH bundle](#deepseek-harness-bundle). It takes the repository only from
`KB_WORKSPACE_ROOT`. Besides the reasons that stop every update, it stops without changes
when:

- APM installed the wiki, or `apm.lock.yaml` cannot be read;
- a change would follow a link out of the repository;
- a file of the `wiki` skill that it would replace or remove differs from every version
  released since 0.5.0, apart from line endings;
- the `wiki-manager` entry of a client config is newer than the kit, or names no plain
  `X.Y.Z` version, for example `latest`;
- Docker is running, but the image can neither be pulled nor found locally. The image is
  pulled before any file changes; without a running Docker the files are updated anyway.

## Runner and container

- One container per repository. Container and KB volume names include a hash of the
  canonical repository path, so equally named folders stay isolated; the `hf-cache` model
  volume is shared. `KB_CONTAINER_NAME`, `KB_VOLUME`, and `HF_CACHE_VOLUME` override the
  names; volumes take a name, not a path. Never use one `KB_CONTAINER_NAME` or `KB_VOLUME`
  for several repositories: they would replace each other's container or mix their
  indexes.
- Moving or re-cloning a repository changes the names. Remove the old container with
  `docker rm -f <name>-kb` and its volume with `docker volume rm <name>-kb-data`.
- The container outlives its clients. Any number of them attach to the same one, also when
  they start at the same time. A stopped or abandoned container, or one with
  other mounts, is replaced on the next start and keeps its restart policy.
- A container with another image or other service settings is used as it is, because other
  sessions may be using it. A warning on stderr names the differences and the `restart`
  command that applies yours.
- `wiki/` may be a link only if it stays inside the repository.
- `KB_IMAGE` overrides the image, and `status` reports the override. The default is the
  version tag of the release, not a digest; it is pulled only when it is not present.
- The restart policy is Docker's default unless `--keep-warm` or `KB_RESTART_POLICY` sets
  one. Only `stop` followed by `start` drops it.
- `docker` is taken from `PATH`, never from the repository or a `node_modules` folder.

### Git worktrees and submodules

A worktree is a separate checkout: a session started in it gets its own container, and a
session in the main checkout sees only the main checkout. The git data of a worktree or
submodule lies outside the checkout, so the runner mounts it read-only at
`/repository-git` and sets `GIT_DIR`, `GIT_COMMON_DIR` (worktrees) and `GIT_WORK_TREE`.
This needs git data that points back to the checkout. After moving a worktree by hand, run
`git worktree repair`; until then nothing extra is mounted and `wiki_verify` answers
`git_head_unreadable`. So it does in a repository made with `--separate-git-dir`, whose
git data does not point back.

### Settings

`KB_*` variables come from the environment of the process that starts the container: the
`env` of the client's MCP entry, or your shell for `wiki-kit` commands. They are fixed
when the container is created. After a change in the shell, run `restart .`; after a
change in an MCP entry, run `stop .` and open a new session. `KB_WORKSPACE_ROOT` is an
exception: only `mcp` and `update --unattended` take the repository from it, the other
commands use their target argument.

The runner passes the service settings listed in
[kb-service](../kb-service/README.md#settings) that are marked there. Its own settings:

| Setting | Default | Meaning |
|---|---|---|
| `KB_PORT` | derived from the path | host port, 1111-9999 |
| `KB_FIND_FREE_PORT` | `1` | try other ports when it is taken; `0` fails instead |
| `KB_BIND_ADDRESS` | `127.0.0.1` | see [Network access](#network-access) |
| `KB_LAZY_INIT` | `1` | `0` waits for the container before answering the client |
| `KB_WARMUP_TIMEOUT_MS` | `100000` | how long a call waits for the container |
| `KB_HEALTH_TIMEOUT_MS` | `120000` | how long a container may take to become healthy |
| `KB_DOCKER_DAEMON_TIMEOUT_MS` | `30000` | how long to wait for the Docker engine |
| `KB_CHANGE_POLL_MS` | `3000` | how often to look for note changes; `0` disables |
| `KB_ATTACH_ONLY` | unset | `1` never starts a container |
| `KB_WORKSPACE_ROOT` | working directory | the repository `mcp` serves; `update --unattended` has no default |
| `KB_UPDATE_CHECK` | `1` | `0` turns off the check for [new versions](#updates) and the updates by DSH |
| `KB_STATE_DIR` | `~/.wiki-kit` | where the check keeps its data; set it in your own environment, not in an MCP entry |

Codex starts MCP servers with a filtered environment, so set `KB_*` values in the
entry's `env` (or list them in `env_vars`), not only in the shell.

### Network access

The service has no authentication and exposes write tools, so its port is bound to
`127.0.0.1`. Another address needs both `KB_BIND_ADDRESS` and
`KB_ALLOW_NETWORK_EXPOSURE=1`, behind your own access control. Set the same address for
every client of the repository: a session or `start` with another one gets an error, and
`restart .` applies it.

Against web pages that reach the port through the browser, the MCP endpoint and
`/changes` answer only requests whose `Host` is a loopback name (otherwise HTTP 421) and
whose `Origin`, if any, is loopback or the same host (otherwise 403). `KB_ALLOWED_HOSTS`
adds host names, separated by commas: ports are ignored, `*.example.com` works, a bare
`*` turns the `Host` check off, and a value that is not a host name stops the service
from starting. Clients that use a LAN name or `host.docker.internal` need it. The runner
always presents a loopback name. `/health` and `/version` are open.

### Startup

Clients give an MCP server little time to start (Claude Code 30 s by default). The
runner answers `initialize`, `ping`, `tools/list` and `resources/templates/list` at once
from `wiki-manager-manifest.js` (kept equal to the service by
`kb-service/tests/test_manifest_parity.py`) and starts the container in the background.
Other calls wait for it. After `KB_WARMUP_TIMEOUT_MS` they return a "warming up" error;
after a failed start they return the reason, and the next call tries again. A container
that already accepts calls but is still loading its model gets the rest of that time.

With `KB_LAZY_INIT=0` the runner starts the container first, passes the service's own
`initialize` reply through, and sends no resource notices. Lifecycle commands and
`KB_ATTACH_ONLY=1` also block, so that their exit code reports the result.

Client timeouts written by the installer: Claude Code `MCP_TIMEOUT=150000`, Codex 150 s
start and 120 s per call, OpenCode 150 s.

### Long-running sessions

A session recovers when the container stops, restarts, or moves to another port, also
after `wiki-kit stop`: its next call starts or finds the container again. The runner uses
a service session only after checking that it is with this repository's container.

A request is sent again, once, only if that is safe:

- it cannot have run: the connection was refused, or the service rejected the session
  (HTTP 404);
- or it only reads, and the connection broke.

Nothing is sent again after a timeout (30 s once the service is ready), and a write is
never sent again once it may have arrived. The error then says that the change may still
have been applied.

A cancelled call gets no reply. If it was still waiting it is never sent; if it was
running, the service is told at once, but a change already being made can still complete.

### Temporary containers

`wiki-kit search` and `wiki-kit schema-report` use the repository's container if it is
running. Otherwise they start a temporary one, `<name>-cli`, and remove it afterwards,
also on Ctrl-C; `stop` removes one that a killed run left behind. Its index volume,
`<name>-kb-data-cli`, is kept, so that only the first run indexes every note. You can
delete it with `docker volume rm`. Runs for one repository take turns.
Both commands wait up to 10 minutes for the index and then exit with an error.
`schema-report` exits non-zero for error-level findings; its verification queue is shown
only with `--json`.

### Resource change notices

The service records note changes, and changes of the verification queue, in a log of
about 256 entries (`GET /changes`). The runner polls it and sends
`notifications/resources/list_changed` for created or deleted notes and
`notifications/resources/updated` for subscribed URIs; a rename is a delete plus a
create. After a container restart it notifies everything.

### Crash-dump protection

The Linux service disables core dumps before it loads native dependencies and refuses to
start if it cannot; containers also run with `--ulimit core=0:0`. Ptrace attachment is
disabled. Image commands that bypass `python -m kb_service` bypass this.

## Index and search

The current index schema is 9 and the MCP tool contract is 11.

`KB_ROOT/index.db` (SQLite, WAL) holds one row per note and an FTS5 keyword table; Chroma
holds the vectors. The notes and keyword rows of a pass are committed in one transaction,
and each store read uses one snapshot. Notes touched by an interrupted pass are marked and
redone by the next one. A note whose text did not change is not embedded again: when only
its evidence or verification state changed, just the packet is updated.

An index from an incompatible store version is dropped and rebuilt. An unreadable
`index.db` or a corrupt vector store is moved aside and rebuilt; the notes are never
touched.

Vector and keyword hits are fused by rank. Keyword scores come from `bm25()`, with the
best hit normalised to 1.0; a hit that only keywords found needs at least
`KB_LEXICAL_MIN_SCORE`, and one shared ordinary word is not enough. `path_prefix` and the
inactive statuses are filtered inside both queries.

While the first pass after a start is running, searches can miss notes and say so with
`diagnostics.indexing`.

### Relations

`relations:` entries point at note paths or `applies_to` values; `applies_to` itself
yields implicit edges. `wiki://graph` serves `nodes`, `edges`, `dangling` and `counts`,
and `wiki_search(relations=true)` adds `relations: {out, in}` to each result, at most 12
each. The report's `summary.relation_count` counts every parsed relation; the graph's
`counts.relations` only resolved ones that do not point at the note itself.

### Verification

`wiki_verify` writes a `verification:` block (`commit`, `date`, `by`, `result`, `scope`)
into the note's frontmatter. Each indexing pass compares the anchors of such a note
between that commit and git HEAD. Only committed changes count; a deleted or renamed
anchor counts as changed; anchors inside the wiki folder are ignored.

The queue (`wiki://verification`, and `verification` in the schema report) holds notes
that are active or have no status, with these reasons:

| Reason | Meaning |
|---|---|
| `evidence_changed` | an anchor changed since the recorded commit |
| `dependency_changed` | a note it `depends_on` or `implements` has `evidence_changed` (one hop; listed in `via`) |
| `uncertain` | the last check was recorded as uncertain |
| `never_verified` | no `last_verified` date |
| `stale` | a `KB_STALENESS_KINDS` note older than `KB_STALENESS_DAYS` |
| `baseline_unavailable` | the block has no commit, or this checkout does not have it (shallow clone, squash merge) |

A note without a block is not queued for changed anchors. `dependency_changed` clears when
the upstream note is verified, not the dependent one.

The watcher reads git HEAD every `KB_WATCH_INTERVAL_SECONDS` and requests a full pass
when it moves. With `0` there is no watcher: commits and edits made outside the tools
are picked up only at startup.

Git runs with the repository's own hooks, filters and fsmonitor disabled, so its config
cannot start programs in the container.

## Health signals

`GET /health` reports the service, and the schema report repeats the index part under
`index`:

- `status`: `ok`, `starting` (both HTTP 200), or `degraded` (503: the first pass or two
  requested passes in a row failed).
- `index_incomplete`: some notes are missing from search or have old text there. `status`
  can be `ok` at the same time.
- `invalid_notes`: how many notes cannot be indexed; the schema report gives their names
  and reasons. One bad note does not stop the others.
- `retry_error`: why the last pass failed. Failed work is retried after 5 s, then
  at growing intervals up to 5 minutes.

The schema report raises, among others:

| Finding | Raised when |
|---|---|
| `invalid_frontmatter`, `unreadable_note`, `unindexable_note` (error) | The note is not indexed: its YAML does not parse, it is not UTF-8, or something else in it cannot be indexed. |
| `temporarily_unreadable` | Another program holds the note, or it may not be read. Search keeps the last indexed text, and the note is retried. |
| `packet_not_compiled` (error) | The note has none of the known sections. |
| `missing_or_invalid_kind`, `missing_required_section`, `missing_last_verified` (error) | The shape is incomplete. Pending notes need no `last_verified`. |
| `stale_verification` (warning) | A `rule` or `decision` note (`KB_STALENESS_KINDS`) is older than `KB_STALENESS_DAYS` (90). |
| `pending_overdue` (warning) | A pending note's `captured` date is older than `KB_PENDING_MAX_DAYS` (7). |
| `changed_evidence_anchors` (info) | Anchored files changed since the last indexing. An audit hint; on its own it does not set `verification_required`. |

Directory and glob anchors change only when files appear or disappear. File anchors
compare git blob identities with normalized line endings, so staging, committing, or
CRLF checkouts are not reported as changes. Files with a git filter, such as Git LFS,
count as changed only once the change is staged or committed.

Search results carry the same signals. `evidence_state` is `not_required` for a glossary
note without evidence.

## DeepSeek Harness bundle

Supported DSH range: `>=0.3.0-rc.1 <0.4.0-0`.

On the first direct user prompt the bundle reads the `wiki-manager` entry of the
workspace's `.mcp.json` and mounts it on that agent only (`mcp__wiki-manager__*`).
Opening a workspace starts nothing; prompting in it does, without asking. Do not add a
second global MCP client for the same server.

- DSH fixes a step's tools before the bundle runs, so the first model request has no wiki
  tools. They arrive from the second request on, once the server has answered.
- Subagents get no wiki tools, because their prompts are not direct user messages.
- A server that fails is retried five times. If it stays away, a prompt at least 2
  minutes after the last start mounts it again.

**What a repository may configure.** The entry must be
`npx -y @ihorleleka/wiki-kit[@<version>] mcp`, where the version is exact, `latest` or left out.
Its `env` may hold tuning, timeout and port settings; `REPOSITORY_ENV` in
`workspace-mcp.mjs` lists them. Settings that choose code, name containers or volumes,
reach host paths, open the network or keep the container running belong in your own
environment: `KB_IMAGE`, `KB_CONTAINER_NAME`, `KB_VOLUME`, `HF_CACHE_VOLUME`,
`KB_RESTART_POLICY`, `KB_RERANKER_MODEL_PATH`, `KB_WORKSPACE_ROOT`, `KB_BIND_ADDRESS`,
`KB_ALLOW_NETWORK_EXPOSURE`, `KB_ALLOWED_HOSTS`, `KB_LIFECYCLE_COMMAND`.

Anything else turns the wiki off in that workspace, with a warning in the log. So does a
`wiki` link that leaves the workspace, or an `npx` that lies inside it. `disabled: true`
and `enabled: false` are respected; other clients' fields are ignored. `npx` starts in
a directory of the bundle, so a repository's `.npmrc` and `node_modules` have no
effect; your own `~/.npmrc` applies.

**Automatic recall** runs once per turn, for a direct user message. One abstract search
offers up to three notes, at most 900 characters, as evidence for that turn, each by its
summary packet if it has one. A note
qualifies when it scores at least 0.5, shares two terms or one identifier with the
prompt, and is active, complete, verified within `KB_STALENESS_DAYS`, backed by
unchanged evidence, and not marked for verification. Glossary notes without evidence
therefore never qualify. The text is removed when the turn ends, or at the next prompt
if the turn failed or was cancelled.

A prompt waits at most 2.5 s for the start and the search together. If the wiki does not
answer in time, the prompt goes on without it, the start continues in the background,
and recall pauses for 60 s or until the wiki answers. A prompt that starts with `$wiki `
searches without the score and trust rules and waits up to 60 s. Prompt history is not
captured.

**Updates.** If the entry names an exact version older than the bundle, the bundle runs
its own version's [`update --unattended`](#unattended-updates) before it mounts the wiki.
The update runs in the background for at most 10 minutes, once at a time per repository;
the wiki tools arrive after it. With that prompt or the next one the agent is told to
report the new version and that there are files to commit. If the update fails, the log has
a warning, the wiki starts anyway, and DSH tries again only after a restart. If only the
container step failed or ran out of time, the files are updated: the agent reports the new
version as usual, and the log says what is missing.

A newer version, `latest` or no version is left alone, and so is a repository whose
`apm.lock.yaml` cannot be read. In a repository installed through APM the agent gets the
normal offer instead, once per session, with the bundle's version as the new one and in
both commands. The runner's own offer is off in DSH; the bundle checks npm by the same
rules and has the agent mention each newer bundle once.

`KB_UPDATE_CHECK=0` in the entry or in your own environment turns all of this off, and so
do `CI` and `KB_IMAGE`. Bundles up to 0.8.0 reject an entry that sets `KB_UPDATE_CHECK`
and turn the wiki off there, so update the bundle first.

When updating DSH libraries, follow the peer ranges of the supported runtime (0.3.0-rc.3
needs Cordis `~4.2.1` and Schemastery `~3.20.1`), not npm `latest`. The bundle's DSH
peers are all optional, so `npx` does not download them for other clients; DSH supplies
them.

## Development

Repository layout: `skills/` (APM-installable skills; `apm.yml` at the root also
declares the `wiki-manager` MCP entry), `runtime/` (the runner, contract and manifest,
run by `wiki-kit mcp`), `bin/` (installer CLI), `packages/dsh-local-rag-wiki/` (DSH
bundle), `kb-service/` (container service). Keep `apm.yml` `version` and its `npx` pin
equal to `package.json`; `npm test` checks it. After a change in `skills/wiki/`, add the
file's new hash to `runtime/released-skill-files.js`; `npm test` prints it.

```bash
npm ci
npm test                      # update check, installer, DSH bridge, HTTP bridge (no Docker)
npm run verify:runner         # needs Docker; exercises container lifecycle
```

The Python suites are described in [kb-service](../kb-service/README.md#tests).

The search quality gate asks a real index, with the real model, the questions in
`kb-service/tests/retrieval-evaluation.json` and fails when the results fall below the
thresholds in that file. It takes about 20 seconds in a built image, which already
contains the tests and the model:

```bash
docker build -t local-rag-wiki:dev kb-service
docker run --rm --cpus 2 local-rag-wiki:dev python -m kb_service.evaluation --wiki-root /app/.knowledge-service/tests/fixtures/retrieval-wiki --dataset /app/.knowledge-service/tests/retrieval-evaluation.json
```

The `Verify` workflow runs `npm test`, `npm run verify:runner`, the Python unit suite
(3.11 and 3.14) and the search quality gate, with an image built from the checkout, and
the tests without DSH also on Node 22, the oldest supported version. It runs on pushes to
`main`, on pull requests and when started by hand; a newer run for the same branch or pull
request cancels the older one. On `main` it also saves the image's build cache for the
next release, so push a release tag only after `Verify` has passed there.

Pushing an `X.Y.Z` or `vX.Y.Z` tag starts one release run,
[npm-publish.yml](../.github/workflows/npm-publish.yml):

1. It calls [docker-release.yml](../.github/workflows/docker-release.yml), which runs the
   Python unit suite, builds the image, tests it (search quality gate included) and pushes
   it to Docker Hub.
2. Only after that push, it runs `npm test` and publishes to npm. Client configs pin the
   npm version and that version pins the image tag, so npm never gets a version without
   its image.

If only the npm step failed, use "Re-run failed jobs", or start `npm Publish` by hand on
the tag: a manual start builds no image and stops if the image is not on Docker Hub. npm
uses trusted publishing (no stored token; see the workflow header for the one-time setup),
which is tied to the file name `npm-publish.yml`. Announce a release only when the whole
run has finished.
