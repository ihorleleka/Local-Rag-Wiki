# MCP resources and surface cleanup — design

Date: 2026-12-16. Size: small-to-medium change across kb-service, runner and tests.

## Why

Expose the wiki through standard MCP Resources so resource-aware clients and
adapters (for example OpenAI mcpfs, which mounts `resources/` as files) can
browse it without tool calls — with no client-specific code. At the same time,
cut tool-surface and test weight that no longer earns its keep.

## Goals

- Resources: `wiki://tree` (JSON), `wiki://schema` (JSON audit report), one
  listed resource per note `wiki://notes/<path>` (`text/markdown`), plus the
  template `wiki://notes/{path*}` for direct reads.
- The stdio runner advertises the `resources` capability from the first
  `initialize`, so clients see resources even while Docker warms up.
- A smaller, stricter tool surface (below), with MCP tool annotations.
- Tests that exercise the real FastMCP/FastAPI stack instead of hand-written
  fakes of them, and one exact parity check between the runner's static
  manifest and the service's real `tools/list`.

## Non-goals / anti-goals

- No mcpfs-specific code or paths. No MCP Skills extension (later, separately).
- No writable resources; writes stay tools with existing path protections.
- Do not change retrieval/indexing behaviour or the on-disk index schema.

## Approaches considered

1. **Resources in the service, runner advertises + forwards (chosen).** One
   source of truth (FastMCP); runner adds the capability and answers
   `resources/templates/list` statically, forwards list/read after warm-up.
2. Runner serves resources by reading `wiki/` from disk itself. Duplicates path
   safety and metadata logic in JS; rejected.
3. Templates only, no per-note listing. Smallest, but file-style mounts cannot
   enumerate templates, so the wiki would look empty; rejected.

## Decided changes (my calls, owner delegated the how)

Tool surface (tool contract 8 → 9):
- Remove `wiki_list` — duplicated by `wiki_tree` and now by `resources/list`.
  The doctor probe and runner tests use `wiki_tree` instead.
- `wiki_search.depth` becomes an enum (`abstract` | `packet`); invalid values
  are rejected instead of silently coerced.
- Search items: chunk results use `source` (not `source_file`) like packets;
  drop `tier`; diagnostics drop `result_count` and the `depth` echo.
- Mutation results drop `index_status` / `index_generation` (always
  "scheduled" / an internal counter).
- Annotations: read tools `readOnlyHint`; `wiki_delete` / `wiki_write` /
  `wiki_rename` `destructiveHint`; `wiki_edit` / `wiki_capture` non-destructive.
- Shorter tool descriptions (no internal jargon such as L0/L1/L2).

Tests:
- `kb-service/tests/test_app.py` uses real `fastapi` + `fastmcp` (CI unit job
  installs the two pinned packages) via the in-memory `fastmcp.Client`; the
  fake FastAPI/FastMCP classes go. The fake index stays.
- Replace the regex Python-signature parity check in `scripts/verify.js` with a
  Python test comparing the real `tools/list` to the JS manifest (via `node`).
- Cut checks that pin prose, duplicate other checks, or test fakes (list from
  an audit of the verify scripts and indexer tests, applied in the plan).

## Left to the builder

Exact description wording, the order of resources in listings, and which
individual low-value checks to merge versus delete.
