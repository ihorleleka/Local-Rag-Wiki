# kb-service

`kb-service` is the Dockerized MCP knowledge service used by Local-Rag-Wiki.

It indexes repository wiki notes and serves retrieval and safe write tools. How the index,
search, verification and health signals work is described in the
[technical reference](../docs/technical.md).

## Endpoints

- health: `GET /health`
- MCP: `POST /mcp/` (also available at `/mcp`)
- note changes: `GET /changes`
- version metadata: `GET /version`

The MCP endpoint and `/changes` refuse foreign `Host` and `Origin` headers; see
[network access](../docs/technical.md#network-access).

## MCP tools

- read: `wiki_search`, `wiki_read`, `wiki_tree`, `wiki_schema_report`
- write: `wiki_edit`, `wiki_write`, `wiki_capture`, `wiki_delete`, `wiki_rename`
- verification: `wiki_verify(path, result, scope)`

Read tools carry the MCP `readOnlyHint`; `wiki_write`, `wiki_delete` and `wiki_rename`
carry `destructiveHint`. Paths are relative to the wiki folder; a `wiki://notes/<path>`
URI is accepted too.

**`wiki_search`** has two depths: `"abstract"` returns one-line summaries and `"packet"`
(default) compact context packets; `wiki_read` returns the full note. `path_prefix` scopes
the search to a folder, `relations` adds each result's relations, and `include_inactive`
adds deprecated and superseded notes.

- Results are packets or raw chunks of a note. Packets, abstracts and chunks all state how
  far the note can be trusted: status, last verification, schema, freshness, evidence, and
  `verification_required` with its reasons. Age is judged when the note is read.
- Pending notes are candidates, not facts; every status other than `active` requires
  verification.
- `diagnostics.miss` and `diagnostics.message` explain an empty result: nothing
  relevant, a `path_prefix` without a readable note, or an index that is still being built
  (`diagnostics.indexing`).

**`wiki_tree`** lists notes with kind, status and freshness. Folders below `max_depth`
show a `note_count` instead of their contents.

**`wiki_schema_report`** returns the last audit and refreshes it in the background.
Until the first one finishes the report is empty and says so in `message`; call again
until `audit.stale` is false.

## MCP resources

The same knowledge is readable as MCP resources, so resource-aware clients need no tool
calls. Resources are read-only:

- `wiki://notes/<path>` (`text/markdown`): one per indexed note, also through the template
  `wiki://notes/{path*}`
- `wiki://tree`, `wiki://schema` (`application/json`): the results of `wiki_tree` and
  `wiki_schema_report`
- `wiki://graph` (`application/json`): notes, entities and their relations
- `wiki://verification` (`application/json`): the notes to check again, with reasons

Lists are paged (`KB_RESOURCE_PAGE_SIZE`; follow `nextCursor`).

## Writing

Markdown notes are the source of truth. Writes replace the file atomically, so a failed
write leaves the old note. On native Linux, files keep their owner and mode, and new
ones take those of their folder. Every successful write schedules a reindex and returns
at once; `wiki_read` shows the new text immediately, search a few seconds later.

- `wiki_edit(path, old_text, new_text)` is preferred for existing notes. It replaces
  exactly one literal occurrence; empty `new_text` deletes it. CRLF/LF differences are
  tolerated and the note keeps its own line endings.
- `wiki_write` creates a note or replaces a whole one.
- `wiki_capture` records a session finding as a `pending` `investigation` note, to be
  verified and promoted, or deleted.
- `wiki_verify` writes only the note's `verification` block and, for `confirmed`,
  `last_verified`. Everything else in the note stays byte for byte.
- New notes and folders must have names that git and Windows can hold.

Concurrent writers are not locked against each other: the last completed write wins.

A `warning` in an `ok` answer means that the note was saved but its frontmatter does not
parse, so it cannot be indexed. A `conflict` answer means that nothing was written:

| `reason` | Tools | Meaning |
|---|---|---|
| `not_found` | edit, verify, delete, rename | no such note |
| `text_not_found`, `ambiguous_match` | edit | `old_text` occurs nowhere, or more than once: read the note again and choose a unique fragment |
| `destination_exists` | rename, capture | the target path is taken |
| `inbound_links_exist` | delete, rename | other notes name this one in a `[[link]]` or a relation; `inbound_links` lists the notes, `inbound_relations` the relations |
| `pending_note` | verify | a pending note must be promoted first |
| `no_frontmatter`, `invalid_frontmatter` | verify | there is no frontmatter to write to, or it cannot be updated safely |
| `git_head_unreadable` | verify | a repository without commits, or git data the service cannot reach |

Ordinary Markdown links do not block a delete or rename; the answer lists the notes that
have them in `markdown_links`.

## Settings

Settings marked with * are passed on by the wiki-kit runner; `KB_PORT` there means the
host port. The others apply only when you run the image yourself.

| Setting | Default in the image | Meaning |
|---|---|---|
| `KB_WIKI_ROOT`, `KB_REPOSITORY_ROOT`, `KB_ROOT` | `/workspace/wiki`, `/repository`, `/workspace/.kb` | notes, repository (read-only is enough), index |
| `KB_PORT`, `KB_HOST` | `1111`, `0.0.0.0` | listening address |
| `KB_MCP_PATH`, `KB_HEALTH_PATH` | `/mcp/`, `/health` | endpoint paths |
| `KB_ALLOWED_HOSTS` * | empty | extra `Host` names |
| `KB_TOP_K` *, `KB_MAX_TOP_K` | `8`, `20` | results per search, and the limit |
| `KB_MIN_RELEVANCE` * | `0.35` | minimum score |
| `KB_CHUNK_TOKENS` *, `KB_MERGE_ADJACENT_WINDOW` * | `220`, `1` | chunk size, neighbours merged into a hit |
| `KB_EMBEDDING_BATCH_SIZE` | `64` | texts embedded at once |
| `KB_HYBRID_SEARCH` * | `1` | `0` turns keyword search off |
| `KB_LEXICAL_CANDIDATES` *, `KB_LEXICAL_MIN_SCORE` * | `50`, `0.35` | keyword candidates and their minimum score |
| `KB_RRF_K` *, `KB_DENSE_WEIGHT` *, `KB_LEXICAL_WEIGHT` * | `60`, `1.0`, `1.0` | rank fusion |
| `KB_EVIDENCE_CHANGED_PENALTY` * | `0.05` | ranking penalty for changed or missing evidence |
| `KB_EVIDENCE_MAX_ANCHORS` *, `KB_NOTE_MAX_LINES` * | `12`, `200` | limits the schema report warns about |
| `KB_STALENESS_DAYS` *, `KB_STALENESS_KINDS` * | `90`, `rule,decision` | age limit, and the kinds it warns about |
| `KB_PENDING_MAX_DAYS` * | `7` | age at which a pending note is overdue |
| `KB_WATCH_INTERVAL_SECONDS` * | `15` | how often files and commits are checked; `0` disables |
| `KB_RESOURCE_PAGE_SIZE` * | `200` | entries per page of every list, at least 50 |
| `KB_CAPTURE_DIR` | `investigations` | where `wiki_capture` puts notes |
| `KB_RERANKER` *, `KB_RERANKER_MODEL_PATH` *, `KB_RERANKER_TOP_N` * | `0`, empty, `20` | optional cross-encoder: a folder with `model.onnx` and `tokenizer.json` |

`KB_EMBEDDING_MODEL` has no effect: the service always uses `all-MiniLM-L6-v2` and
logs a warning for any other value. An invalid number stops the service with an error that
names the setting.

## Run directly (without wiki-kit)

```bash
docker run --rm \
  -p 127.0.0.1:1111:1111 \
  -v "$(pwd):/repository:ro" \
  -v "$(pwd)/wiki:/workspace/wiki" \
  -v "kb-data:/workspace/.kb" \
  -v "kb-models:/root/.cache/chroma" \
  <image>
```

## Tests

The unit suite replaces the index dependencies (Chroma, the model) with fakes but uses the
real MCP stack. From the repository root, with Python 3.14 or newer, install `fastapi`,
`fastmcp` and `python-frontmatter` at the versions in `pyproject.toml`, then run:

```bash
python -m unittest discover -s kb-service/tests -p 'test_*.py'
```

The integration suite uses the real Chroma, temporary storage, and in one test the real
embedding model (about 80 MB, downloaded once). It needs the whole service and runs
separately, because the unit suite replaces modules in process:

```bash
python -m pip install ./kb-service
python -m unittest discover -s kb-service/tests -p integration_real.py -v
```

Tests that need Linux are skipped on other systems. Dependency pins are intentional:
take compatible patch updates after both suites pass, and evaluate major upgrades
separately.

## License

MIT. See [LICENSE](./LICENSE).
