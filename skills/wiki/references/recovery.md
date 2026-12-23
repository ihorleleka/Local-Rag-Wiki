# Wiki Service Recovery

Load this when `wiki-manager` is configured but the `wiki_*` tools are missing
or their calls fail.

Tell the user that the wiki service is not available and that your answer rests
on unindexed local files; do not switch to local files silently.

Ask the user before you start Docker, install anything, or change MCP settings.
Use the wiki-kit version pinned in the `wiki-manager` entry as `<version>`.

## Tools are listed but calls fail

The session is fine; the container behind it is not. The error says why. Fix the
cause and repeat the call in the same session: each new call tries again, and a
stopped container is started by the next call.

- `wiki-manager is warming up`: still starting. Retry in 30-60 seconds.
- `wiki-manager could not start: ...`: act on the reason that follows.
  - Docker CLI not found, or the Linux engine is unavailable: Docker must be
    installed or started. `Docker is slow to answer`: retry.
  - `Could not pull the wiki image`: network access, or a wrong `KB_IMAGE`.
  - `Port ... is already in use`: stop that program or set `KB_PORT`.
  - `did not become healthy`, `stopped while it was starting`: run
    `npx -y @ihorleleka/wiki-kit@<version> doctor . --live`, then `restart .`.
- `The change may still have been applied`: read the note before you repeat a
  write.

## Tools are not listed

The client did not start the server, so Docker is not the cause. Check, in order:

- The session was opened in the repository root, where the MCP config is.
- The client's own config has a `wiki-manager` entry: `.mcp.json`,
  `.vscode/mcp.json`, `.codex/config.toml`, or `opencode.json(c)`.
  `npx -y @ihorleleka/wiki-kit@<version> doctor .` checks them.
- The user approved the server, or trusted the project (Codex ignores the config
  of an untrusted one).
- `npx` works: Node.js 18+, and network access for the first download.

Then the user must open a new session, or reconnect with `/mcp` in Claude Code.

## Meanwhile

Read `wiki/` files directly. If Docker works, these need no `wiki_*` tools:

- `npx -y @ihorleleka/wiki-kit@<version> search . "<query>"`
- `npx -y @ihorleleka/wiki-kit@<version> schema-report .`

Both wait until the notes are indexed and may start a temporary container, so
run them one at a time.
