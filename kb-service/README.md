# kb-service

`kb-service` is the Dockerized MCP knowledge service used by Local-Rag-Wiki.

It indexes repository wiki notes and serves retrieval and safe write tools.

## Endpoints

- health: `GET /health`
- MCP: `POST /mcp/` (also available at `/mcp`)
- version metadata: `GET /version`

## MCP tools

- read/retrieval: `wiki_search`, `wiki_read`, `wiki_tree`, `wiki_schema_report`
- write/maintenance: `wiki_edit`, `wiki_write`, `wiki_capture`, `wiki_delete`, `wiki_rename`
- verification: `wiki_verify(path, result, scope)` records a commit-anchored check in the note's `verification` frontmatter block (additive). The queue of notes to re-check is the resource `wiki://verification` and the schema report's `verification` key.

`wiki_search` has two depths: `"abstract"` returns one-line summaries for scanning and `"packet"` (default) returns compact context packets; `wiki_read` returns the full note. Pass `path_prefix` to scope retrieval to a directory subtree. `wiki_tree` lists notes as a directory tree with each note's kind, status and freshness.

Read tools carry the MCP `readOnlyHint`; `wiki_write`, `wiki_delete` and `wiki_rename` carry `destructiveHint`.

## MCP resources

The same knowledge is readable as standard MCP resources, so resource-aware clients and adapters (for example ones that mount an MCP server as files) need no tool calls:

- `wiki://tree` (`application/json`): the `wiki_tree` result for the whole wiki.
- `wiki://schema` (`application/json`): the `wiki_schema_report` result.
- `wiki://graph` (`application/json`): notes, entities and authored `relations` as `nodes`, `edges`, `dangling` and `counts`; `wiki_search(relations=true)` adds per-result `relations: {out, in}`. Tool contract 10.
- `wiki://verification` (`application/json`): the queue of notes to re-check with reasons (`evidence_changed`, `dependency_changed`, `uncertain`, `never_verified`, `stale`, `baseline_unavailable`) and `counts`. Detection runs on indexing passes and sees committed changes only. Tool contract 11.
- `wiki://notes/<path>` (`text/markdown`): one listed resource per indexed note, also readable through the template `wiki://notes/{path*}`.

`resources/list` is paged (`KB_RESOURCE_PAGE_SIZE`, default 200, minimum 50; the size applies to every list the service serves, including tools, templates and prompts; follow `nextCursor`) and cached until the index changes. After each successful reindex the service records note changes in a bounded log (about 256 entries) served at `GET /changes`; the stdio runner polls it and turns changes into `notifications/resources/list_changed` and `notifications/resources/updated`.

Resources are read-only and use the same path checks as `wiki_read`; writes stay tools.

Abstract results include `trust.status`, `trust.last_verified`, schema, freshness,
evidence, and verification signals. Pending investigations are searchable candidates,
not accepted facts; non-active or unknown-status results require verification.
Deprecated/superseded notes require `include_inactive: true`. The DSH bundle's
automatic recall admits only explicitly trusted active results; explicit `$wiki`
and model-directed tools remain available for deliberate inspection. Trust signals
reflect the indexed snapshot, not a guarantee of live behavior or source authority.

Typed note kinds: `rule`, `decision`, `reference`, `runbook`, `glossary`, and `investigation` (durable debugging outcomes, confirmed negative results, and eliminated approaches). `wiki_capture` records a session finding as a pending, unverified `investigation` note that later maintenance verifies, promotes, or deletes.

## Data and write model

- Markdown notes are the source of truth.
- Index store: `KB_ROOT/index.db` (SQLite, WAL) holds the note manifest and an FTS5 keyword table, written in one transaction per reindex; each store read (manifest with revision, keyword search) uses one snapshot; Chroma holds the vectors. Keyword scores come from FTS5 `bm25()` (terms in more than half the notes are skipped, never below one note; best hit normalised to 1.0; keyword-only hits need two matched terms or one identifier-like term). `path_prefix` and the inactive statuses are filtered inside the Chroma and FTS queries, and a scope matching no notes returns empty without querying. When the store has no or an older version (upgrade or fresh volume), schema 8 drops and rebuilds the index (Chroma collection and legacy `manifest.json`); until the first full rebuild finishes, keyword and scoped searches return few or no results. If the drop fails, the deferred startup (the default) reports degraded health and the next restart retries. An unreadable `index.db` is quarantined as `index.db.corrupt-<timestamp>` and rebuilt. See [../docs/technical.md](../docs/technical.md).
- `wiki_read` returns the current complete Markdown content.
- Prefer `wiki_edit(path: str, old_text: str, new_text: str)` for small updates to
  existing notes. It replaces exactly one literal occurrence of `old_text`, with
  no regex, fuzzy matching, or replace-all behavior. `old_text` must be nonempty;
  empty `new_text` deletes the matched text. CRLF/LF differences between the
  fragment and the note are tolerated; the note keeps its own line endings.
- Edit conflicts are `not_found` (note does not exist), `text_not_found` (no exact
  match), and `ambiguous_match` (more than one exact match). Conflicts make no
  writes and schedule no reindex. Re-read the note and choose a unique literal
  context before retrying; do not fall back to a full replacement to bypass a
  conflict.
- Use `wiki_write` for note creation or intentional full replacements; delete
  and rename operate by path.
- Successful edits use the same atomic whole-note persistence as writes.
  If UTF-8 encoding or staging I/O fails, the previous note/manifest is retained
  and the temporary staging file is removed.
- Concurrent updates are eventually consistent, with the last completed replacement winning;
  exact matching is not a whole-note optimistic concurrency guarantee.
- Successful edit, write, delete, rename, and capture calls schedule a targeted
  reindex and return immediately; use a later read/search after indexing completes.

## Runtime defaults

- `KB_WIKI_ROOT=/workspace/wiki`
- `KB_REPOSITORY_ROOT=/repository` (read-only)
- `KB_ROOT=/workspace/.kb`
- `KB_PORT=1111`
- `KB_MCP_PATH=/mcp/`
- `KB_HEALTH_PATH=/health`
- `KB_EMBEDDING_MODEL=all-MiniLM-L6-v2`
- `KB_TOP_K=8`
- `KB_MAX_TOP_K=20`
- `KB_MIN_RELEVANCE=0.35`
- `KB_STALENESS_DAYS=90` (age warnings apply only to `KB_STALENESS_KINDS=rule,decision`)
- `KB_RESOURCE_PAGE_SIZE=200` (page size for every list the service serves, notes per `resources/list` page; minimum 50)
- `KB_PENDING_MAX_DAYS=7` (pending notes older than this are reported as overdue)

## Run directly (without wiki-kit)

```bash
docker run --rm \
  -p 1111:1111 \
  -e KB_REPOSITORY_ROOT=/repository \
  -v "$(pwd):/repository:ro" \
  -v "$(pwd)/wiki:/workspace/wiki" \
  -v "kb-data:/workspace/.kb" \
  -v "kb-models:/root/.cache/chroma" \
  <image>
```

## Verification

From the repository root, run the fast fake-backed unit suite without installing
service dependencies:

```bash
python -m unittest discover -s kb-service/tests -p 'test_*.py'
```

For real FastAPI/FastMCP and Chroma coverage, use an activated repository-local
virtual environment with the service installed (or the project image):

```bash
python -m pip install ./kb-service
python -m unittest discover -s kb-service/tests -p integration_real.py -v
```

Run the real suite separately: the fast suite replaces dependency modules in
process. Integration tests use temporary local storage and deterministic
embeddings; no model downloads or live MCP service are needed. Linux-only
runtime-safety tests are skipped on other operating systems.

Dependency pins are intentional. Take compatible patch updates after both
suites pass; evaluate major upgrades (including FastMCP 4) separately rather than
silently expanding the Python/runtime API contract.

## Related docs

- install and day-to-day use: [../README.md](../README.md)
- health signals and runner internals: [../docs/technical.md](../docs/technical.md)

## License

MIT. See [LICENSE](./LICENSE).
