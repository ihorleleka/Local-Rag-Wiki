# MCP Resources and Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose the wiki as MCP Resources, tighten the tool surface, and replace low-value tests with fewer, real-stack ones.

**Architecture:** FastMCP in `kb-service/src/kb_service/app.py` owns tools and resources (a `Provider` lists one resource per note; a `{path*}` template reads them). The Node stdio runner answers `initialize`/`tools/list`/`resources/templates/list` from `runtime/wiki-manager-manifest.js` while Docker warms and forwards everything else.

**Tech Stack:** Python 3.11+, fastmcp 3.4.11, fastapi 0.162.5, unittest; Node 24, dependency-free scripts.

**Spec:** `docs/superpowers/specs/2026-12-16-mcp-resources-and-cleanup-design.md`

## Global Constraints

- MCP instructions stay ≤ 512 characters (both copies).
- Runner and installer stay dependency-free (`package.json` has no `dependencies`).
- Tool contract version 8 → 9 in `kb-service/src/kb_service/contract.py` and `runtime/wiki-manager-contract.js`; index schema stays 7; release version unchanged.
- Resource URIs: `wiki://tree`, `wiki://schema`, `wiki://notes/<path>`, template `wiki://notes/{path*}`.
- No mcpfs-specific code; resources are read-only.

## Review Focus

- Reading a note resource with a traversal or non-`.md` path → error from `_resolve_wiki_markdown_path`, never file content (test in Task 1).
- A note added after startup appears in `resources/list` once indexed (listing reads the manifest per call; test in Task 1).
- `resources/list` during runner warm-up waits for the service rather than returning an empty list (Task 3).
- Static manifest drifts from the service (names, schemas, annotations) → Python parity test fails (Task 2).
- Unknown `depth` value → validation error, not silent coercion (Task 2).

---

### Task 1: Resources in kb-service, tests on the real stack

**Files:**
- Modify: `kb-service/src/kb_service/app.py`, `.github/workflows/verify.yml` (unit job: `pip install fastapi==0.162.5 fastmcp==3.4.11`)
- Rewrite: `kb-service/tests/test_app.py` (drop `DummyFastAPI`, `DummyHttpApp`, `DummyMCP`, fake module install for fastapi/fastmcp; keep `DummyKnowledgeIndex` and `IndexMutationCoordinatorTests`)

**Interfaces:**
- Produces: `create_app(...)` sets `app.state.mcp = mcp` (the FastMCP instance) so tests can use `fastmcp.Client(app.state.mcp)`.
- Produces: `class WikiNotesProvider(Provider)` in `app.py`, `__init__(self, index)`; `_list_resources()` returns one `FunctionResource` per `index.list_docs()` entry, uri `wiki://notes/<path>`, `mime_type="text/markdown"`, reading `index.read_doc(path)["content"]`.
- Produces: `@mcp.resource("wiki://notes/{path*}", mime_type="text/markdown")`, `@mcp.resource("wiki://tree", mime_type="application/json")` → `index.tree()`, `@mcp.resource("wiki://schema", mime_type="application/json")` → `audit_coordinator.schedule_refresh(); snapshot()`.

- [ ] Step 1: Rewrite `test_app.py` helpers to call tools through `async with Client(app.state.mcp)`; health via `httpx.AsyncClient(transport=ASGITransport(app))` inside `app.router.lifespan_context(app)`. Add `test_resources_list_tree_schema_and_each_note` (uris == {`wiki://tree`, `wiki://schema`, `wiki://notes/wiki/page.md`}, template `wiki://notes/{path*}`), `test_note_resource_reads_markdown` (text == "document body"), `test_note_listing_follows_index` (append a doc to the fake list → appears), `test_note_resource_rejects_traversal` (fake `read_doc` raises `ValueError` for `..` → `read_resource` raises).
- [ ] Step 2: Run `.artifacts/python-venv/Scripts/python.exe -m unittest kb-service/tests/test_app.py` → resource tests FAIL.
- [ ] Step 3: Implement provider, template and the two JSON resources.
- [ ] Step 4: Run again → PASS. Commit.

### Task 2: Tool surface cleanup + real parity check

**Files:**
- Modify: `app.py`, `contract.py`, `runtime/wiki-manager-contract.js`, `runtime/wiki-manager-manifest.js`, `kb-service/tests/test_app.py`, `kb-service/tests/test_indexer_packets.py` (only if `list_docs` usage changes — it does not; `list_docs` stays as the provider's source)
- Create: `kb-service/tests/test_manifest_parity.py`
- Modify: `scripts/verify.js` (delete `verifyManifestMatchesService` + its registry entry)

**Interfaces:**
- Produces: tools `wiki_search, wiki_read, wiki_tree, wiki_schema_report, wiki_edit, wiki_write, wiki_capture, wiki_delete, wiki_rename` (no `wiki_list`); `depth: Literal["abstract","packet"] = "packet"`.
- Produces: annotations — read-only (`readOnlyHint: true`): search, read, tree, schema_report; `destructiveHint: true`: write, delete, rename; `destructiveHint: false`: edit, capture. All `readOnlyHint` false for mutators, `openWorldHint: false` for all.
- Produces: manifest `TOOLS` entries `{name, description, inputSchema, annotations}` equal to the service's `tools/list` for those keys; manifest `RESOURCE_TEMPLATES = [{uriTemplate: "wiki://notes/{path*}", name, mimeType: "text/markdown", ...}]` equal to the service's.

- [ ] Step 1: Write `test_manifest_parity.py`: skip if `node` missing; load manifest via `node -p "JSON.stringify(require('<abs>/runtime/wiki-manager-manifest.js'))"`; compare with `Client(app.state.mcp).list_tools()` / `list_resource_templates()` dumped `exclude_none`, keys name/description/inputSchema/annotations (tools) and uriTemplate/name/description/mimeType (templates); also assert `contract.js` `requiredTools` equals the tool names and instructions equal and ≤ 512.
- [ ] Step 2: Update `test_app.py` search/mutation expectations: chunk items use `source`; no `tier`; diagnostics keys exactly `miss, minimum_relevance` (+`path_prefix`, `message` when set); mutation results have no `index_status`/`index_generation`; invalid depth raises `ToolError`. Run → FAIL.
- [ ] Step 3: Implement in `app.py`; shorten descriptions; bump contract to 9 in both files; regenerate manifest to match. Run Python suite → PASS.
- [ ] Step 4: Remove `verifyManifestMatchesService`. Commit.

### Task 3: Runner advertises and routes resources; callers drop `wiki_list`

**Files:**
- Modify: `runtime/run-wiki-manager.mcp.js` (warming `initialize` capabilities `{ tools: { listChanged: false }, resources: { listChanged: false } }`; answer `resources/templates/list` from `manifest.RESOURCE_TEMPLATES` before ready; everything else forwards as today)
- Modify: `bin/wiki-kit.js` (`CODEX_TOOLS` drop `wiki_list`; doctor live probe calls `wiki_tree` with `{ max_depth: 0 }`, message "read-only wiki_tree")
- Modify: `scripts/verify.js:645,667`, `scripts/verify-http-bridge.js:357`, `scripts/verify-runner.js:411-474`, `scripts/fixtures/*` as needed (use `wiki_tree`)
- Modify: `packages/dsh-local-rag-wiki/recall.mjs` (miss detection uses `miss` only; drop `result_count` / `source_file` handling)
- Test: `scripts/verify-http-bridge.js` add "lazy init: resources capability and templates answered before ready" (initialize reply has `capabilities.resources`; `resources/templates/list` returns the manifest list without the backend).

- [ ] Step 1: Add the http-bridge test → run `node scripts/verify-http-bridge.js` → FAIL.
- [ ] Step 2: Implement runner change and caller updates.
- [ ] Step 3: `npm run verify` → PASS. Commit.

### Task 4: Test cleanup, docs

**Files:** `scripts/verify.js`, `scripts/verify-http-bridge.js`, `scripts/verify-dsh-mcp.js`, `scripts/verify-runner.js`, `kb-service/tests/test_indexer_packets.py`, `skills/wiki/SKILL.md`, `kb-service/README.md`, `docs/technical.md`, `README.md`

- [ ] Step 1: Cut (from the audit): help-text asserts in `verifyCliCommands`; `--nope` check; prose asserts in `verifyMergedInstall`, `verifyLegacyMigration` (output text, `initialize-wiki` dir), `verifyPublishedPackage` (skill description, `publishConfig`); duplicate skill-content asserts in `assertSkills`; guidance-wording regexes in http-bridge lazy-init tests; `assertDshRuntimeCompatibility`; exact timeout/reconnect constants in verify-dsh-mcp `main`; `assertLegacyContainerIsNotRecreated`; `test_schema_report_compares_evidence_with_the_accepted_manifest_snapshot`; the duplicate capability-fixture subtest.
- [ ] Step 2: Docs: tool list without `wiki_list`, a "Resources" section (URIs above, read-only, works with any resource-aware client such as mcpfs), search `depth` enum.
- [ ] Step 3: `npm run verify` and the full Python unit suite → PASS. Commit.
