# local-rag-wiki

A small, searchable project wiki for AI coding agents. Your repository keeps
short Markdown notes about contracts, decisions, rules, and runbooks in `wiki/`;
agents search them before making decisions and update them when those things
change. Search runs in a local Docker container, one per repository.

Works with Claude Code, Codex, OpenCode, VS Code, and DeepSeek Harness.

## Requirements

- Node.js 18 or newer (for `npx`)
- Docker Desktop or another Docker engine

## Install

From your repository root, with Docker running:

```bash
npx -y @ihorleleka/wiki-kit install .
```

Already installed? Update to the latest version the same way; it pins the new version in every
config and removes files older versions left behind:

```bash
npx -y @ihorleleka/wiki-kit@latest update .
```

The installer adds the `wiki` skill and a `wiki-manager` MCP entry (`.mcp.json`, plus `.vscode/mcp.json`).
Every entry runs `npx -y @ihorleleka/wiki-kit@<version> mcp`, so no scripts are copied into your repo.
The `wiki/` folder is created when the container first starts. Your existing instructions and MCP
servers are kept, and wiki-only text left in `AGENTS.md`/`CLAUDE.md` by older versions is removed.
Commit the result.

Then open a new agent session in the repository root and check that the
`wiki_*` tools are listed (`/mcp` in Claude Code). Accept the project MCP trust
prompt if your client shows one.

### With APM

The repository is also an [APM](https://github.com/microsoft/apm) package (`apm.yml`, `skills/wiki/`)
that declares the same `wiki-manager` entry, so APM writes the skill and the MCP configs for every
target it supports (Claude Code, Copilot, Codex, opencode, Cursor, Gemini):

```bash
apm install ihorleleka/Local-Rag-Wiki
```

APM holds back MCP servers declared by dependencies until you approve them (`apm approve`) or
re-declare the entry in your own `apm.yml`. VS Code has no APM target; run the `npx` installer for
`.vscode/mcp.json`.

### Across several repositories

[Agent Bundler](https://github.com/ihorleleka/agent-bundler) applies APM packages like this one to a whole set of repositories from a single link or `.agentbundle.yaml`. Compose the bundle in the [web editor](https://ihorleleka.dev/forge/agent-bundler/); its `wiki-superpowers` sample installs this wiki together with superpowers. The two complement each other: a bundle sets the agents up, and the wiki gives them the project knowledge.

## Day-to-day use

You mostly don't need to do anything: agents load the `wiki` skill when a
decision depends on project knowledge. In Claude Code you can also type `/wiki`;
other clients use `$wiki`.

Clients that read MCP resources also see every note as `wiki://notes/<path>`,
plus `wiki://tree` and `wiki://schema`, with no client-specific setup. The list
is paged (`KB_RESOURCE_PAGE_SIZE`, default 200), and clients can subscribe: when
notes are created, renamed, edited or deleted, the runner sends
`notifications/resources/list_changed` and `notifications/resources/updated`
within a few seconds of the index catching up (`KB_CHANGE_POLL_MS`, default 3000).

Notes may declare `relations:` (`depends_on`, `implements`, `owns`, `supersedes`,
`affects`) in frontmatter. `wiki://graph` serves the resulting graph of notes and
entities, and `wiki_search` with `relations: true` adds each result's incoming and
outgoing relations. `wiki_verify` records a commit-anchored check in a note's
`verification` frontmatter block, and `wiki://verification` lists the notes worth
re-checking (changed evidence, changed dependencies, uncertain, never verified,
stale); it follows a new commit within one watch interval while the service runs
(`KB_WATCH_INTERVAL_SECONDS`, default 15; `0` disables the watcher, and then
commits are picked up only at startup). The tool contract is version 11.

Good notes are short (about 60-100 lines) and record what is expensive to
rediscover from code:

- contracts between components and why they exist
- architectural decisions and their consequences
- rules every change must follow
- operating procedures and costly debugging findings

Most commits need no wiki change. Ask your agent to update the wiki when a
contract, decision, or rule changes, and to check note health with:

```bash
npx -y @ihorleleka/wiki-kit schema-report .
```

## Troubleshooting

```bash
npx -y @ihorleleka/wiki-kit status .
npx -y @ihorleleka/wiki-kit doctor . --live
npx -y @ihorleleka/wiki-kit restart .
```

- **`wiki_*` tools missing:** start the service with `start .`, then open a new
  session (or reconnect with `/mcp`). Clients read MCP config from the folder
  they start in, so open the repository root, not a parent folder.
- **"Warming up" errors:** the container is still starting (the first start
  downloads an ~80 MB model). Retry in a minute.
- **Slow first call after a reboot:** use `start . --keep-warm` to keep the
  container running across restarts.
- **Search without MCP:** `npx -y @ihorleleka/wiki-kit search . "<query>"`.

`start .`, `stop .`, and `pull .` work the same way.

## DeepSeek Harness

Install the bundle once into the DSH profile you use, then restart it:

```bash
dsh plugin --profile web add @ihorleleka/wiki-kit
```

Open an installed repository as the workspace; the bundle reads the `wiki-manager` entry from `.mcp.json`. The wiki tools appear on the first
prompt, and relevant notes are suggested automatically; prefix a prompt with
`$wiki ` to always search.

## More

- [Technical reference](./docs/technical.md): what each installed file does,
  container behavior, health signals, configuration, DSH internals, development.
- [kb-service](./kb-service/README.md): the search service and its tools.

## License

MIT (see [LICENSE](./LICENSE)).
