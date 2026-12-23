# local-rag-wiki

A small, searchable project wiki for AI coding agents. Your repository keeps
short Markdown notes about contracts, decisions, rules, and runbooks in `wiki/`;
agents search them before making decisions and update them when those things
change. Search runs in a local Docker container, one per repository.

Works with Claude Code, VS Code, Codex, OpenCode, and DeepSeek Harness.

## Requirements

- Node.js 18 or newer (for `npx`)
- Docker Desktop or another Docker engine

## Install

From your repository root, with Docker running:

```bash
npx -y @ihorleleka/wiki-kit install .
```

To update to the latest version later:

```bash
npx -y @ihorleleka/wiki-kit@latest update .
```

Both add the `wiki` skill, connect the clients marked "yes" below to the wiki,
and start the container. Your own instructions, MCP servers, and settings are
kept. If something is in the way, such as a `wiki` skill of your own, they stop, say why
and change nothing ([with APM](#updates) an update can fail halfway). Commit the result,
then open a new agent session in the repository root and check that the `wiki_*` tools are listed (`/mcp` in Claude Code).

| Client | Set up by the installer | What you do | Call the skill |
|---|---|---|---|
| Claude Code | yes, `.mcp.json` | approve the project server when asked | `/wiki` |
| VS Code | yes, `.mcp.json` and `.vscode/mcp.json` | approve the server if asked | `/wiki` |
| Codex | no | add the entry below and trust the project | `$wiki` |
| OpenCode | no | add the entry below | `@wiki` |
| DeepSeek Harness | yes, `.mcp.json` | add the [bundle](#deepseek-harness) | `$wiki <question>` |

### Codex and OpenCode

The installer prints the entry to add, with the current version filled in. Later
updates change only that version. You add it once per repository:

`.codex/config.toml`

```toml
[mcp_servers.wiki-manager]
command = "npx"
args = ["-y", "@ihorleleka/wiki-kit@<version>", "mcp"]
startup_timeout_sec = 150.0
tool_timeout_sec = 120.0
```

`opencode.json`

```json
{
  "mcp": {
    "wiki-manager": {
      "type": "local",
      "command": ["npx", "-y", "@ihorleleka/wiki-kit@<version>", "mcp"],
      "timeout": 150000
    }
  }
}
```

Codex ignores a project's `.codex/config.toml` until you trust the project.

### With APM

The repository is also an [APM](https://github.com/microsoft/apm) package. APM
writes the skill and the MCP entry for the clients you target, including Codex,
OpenCode, Cursor, and Gemini:

```bash
apm install ihorleleka/Local-Rag-Wiki
```

Installed directly like this, the MCP server is configured at once, with no
approval step. APM asks for approval only when another package brings this one
in: run `apm approve`, or declare the server in your own `apm.yml`. The container
starts with the first agent session.

### Across several repositories

[Agent Bundler](https://github.com/ihorleleka/agent-bundler) applies APM packages like this one to a whole set of repositories from a single link or `.agentbundle.yaml`. Compose the bundle in the [web editor](https://ihorleleka.dev/forge/agent-bundler/); its `wiki-superpowers` sample installs this wiki together with superpowers. The two complement each other: a bundle sets the agents up, and the wiki gives them the project knowledge.

### Updates

When a new version is out, your agent offers it, at the earliest 24 hours after
the release:

- **Yes:** the agent updates the repository and names the changed files. Commit
  them and open a new session.
- **No:** you are not asked about that version again in this copy of the repository.

From the version after 0.9.0 on, `update .` refuses to move a repository to an older
version. To go back on purpose, see [the details](./docs/technical.md#going-back-to-an-older-version).

DeepSeek Harness updates repositories [by itself](#deepseek-harness). To turn all of
this off, set [`KB_UPDATE_CHECK=0`](./docs/technical.md#updates) in the `env` of the
repository's MCP entry or in your own environment. If you use DeepSeek Harness, update a
bundle of 0.8.0 or older before you put it in the entry.

Repositories on 0.8.0 or older do not announce new versions yet. Run the update
command [above](#install) once in each of them. From 0.5.0 on, a prompt in DeepSeek
Harness with an updated bundle does the same, except in repositories installed with APM.

The same command works for repositories set up with APM or Agent Bundler: there
it lets APM make the change. If another APM package or an `.agentbundle.yaml`
decides the version, it changes nothing and tells you where to update it. If APM
itself fails, it may leave changed files; `git status` shows them.

## Day-to-day use

You mostly don't need to do anything: agents load the `wiki` skill when a
decision depends on project knowledge. You can also call it yourself, as shown in
the table above.

Good notes are short (about 60-100 lines) and record what is expensive to
rediscover from code:

- contracts between components and why they exist
- architectural decisions and their consequences
- rules every change must follow
- operating procedures and costly debugging findings

Most commits need no wiki change. Ask your agent to update the wiki when a
contract, decision, or rule changes.

Notes can go out of date. When code that a checked note cites changes, the note is
queued for another look: ask your agent to "verify the wiki" from time to time,
after your changes are committed (after the merge, if you squash). To check the
notes for errors yourself:

```bash
npx -y @ihorleleka/wiki-kit schema-report .
```

## Troubleshooting

```bash
npx -y @ihorleleka/wiki-kit status .
npx -y @ihorleleka/wiki-kit doctor . --live
npx -y @ihorleleka/wiki-kit restart .
```

- **`wiki_*` tools missing:** the client did not start the server. Open the
  repository root, not a parent folder, approve the server or trust the project,
  and start a new session (or reconnect with `/mcp`). `doctor .` checks the
  config files.
- **Tools listed, but calls fail:** the error says why; usually Docker is not
  running. Start it and repeat the request in the same session.
- **"Warming up" errors:** the container is still starting. Retry in a minute.
- **Slow first call after a reboot:** use `start . --keep-warm` to keep the
  container running across restarts. To undo it, run `stop .`, then `start .`.
- **Search without MCP:** `npx -y @ihorleleka/wiki-kit search . "<query>"`. If the
  wiki is not running, this starts a temporary container, and the first run has
  to index all notes.

`start .`, `stop .`, and `pull .` work the same way. An open agent session starts
a stopped container again when it next needs it.

## DeepSeek Harness

Install the bundle once into the DSH profile you use, then restart it:

```bash
dsh plugin --profile web add @ihorleleka/wiki-kit
```

Open an installed repository as the workspace. Your first prompt there starts its
wiki, without a separate approval; the model gets the `wiki_*` tools from its
second step, or later if the container is still starting. Relevant notes are
suggested automatically. Prefix a prompt with `$wiki ` to search always.
Subagents have no wiki tools.

If the repository uses an older version than the bundle, DSH updates it at that first
prompt, without asking. The agent then tells you, and you commit the changed files.
Repositories installed with APM are not updated this way: there the agent offers the
update and you decide. DSH also leaves a repository alone when somebody edited the files
of its `wiki` skill. If an update fails, the wiki keeps working on the old version and
the DSH log says why.

The agent also tells you when there is a newer bundle. To update it, run this and
restart DSH:

```bash
dsh plugin --profile web add @ihorleleka/wiki-kit@latest
```

## More

- [Technical reference](./docs/technical.md): what each installed file does,
  container behavior, health signals, configuration, DSH internals, development.
- [kb-service](./kb-service/README.md): the search service and its tools.

## License

MIT (see [LICENSE](./LICENSE)).
