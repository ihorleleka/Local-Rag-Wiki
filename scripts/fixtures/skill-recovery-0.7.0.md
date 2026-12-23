# Wiki Service Recovery

Load this when `wiki-manager` is configured (`.mcp.json`, `.codex/config.toml`,
`opencode.jsonc`, or `.vscode/mcp.json`) but the `wiki_*`
tools are missing or their calls fail.

Tell the user the wiki service is not connected and that your answer rests on
unindexed local files; do not switch to local files silently. A "warming up"
error means the container is still starting: retry shortly.

## Recover

- Start or check the service: `npx -y @ihorleleka/wiki-kit start .`
  (also `restart .`, `stop .`, `status .`, `doctor . --live`).
- Tools missing at session start stay missing: after the service is up, the
  user must open a new session (or run `/mcp` and reconnect in Claude Code).
- Claude Code needs `MCP_TIMEOUT=150000` for a cold start; the installer sets it
  in `.claude/settings.json`.
## Meanwhile

Read `wiki/` files directly, validate notes once with
`npx -y @ihorleleka/wiki-kit schema-report .` (run it in the repository root; it starts a temporary container), and search with
`npx -y @ihorleleka/wiki-kit search . "<query>"` (`--json` for raw output).
