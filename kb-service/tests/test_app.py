"""App-level behaviour through the real FastAPI and FastMCP stack.

Only the knowledge index is faked: it would otherwise need Chroma and an
embedding model. Tools and resources are exercised with the in-memory
``fastmcp.Client``, so schemas, validation and serialization are the real ones.
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import json
import sys
import threading
import time
import types
import unittest
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import Lock

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from fastmcp import Client  # noqa: E402
from fastmcp.exceptions import ToolError  # noqa: E402


@dataclass
class DummySearchResult:
    source_file: str
    chunk_id: str
    score: float
    context: str


async def poll_until(condition, timeout=5.0):
    """Poll until ``condition()`` holds; returns whether it did within the timeout."""
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() >= deadline:
            return False
        await asyncio.sleep(0.005)
    return True


class DummyKnowledgeIndex:
    last_instance: "DummyKnowledgeIndex | None" = None

    def __init__(self, settings):
        self.settings = settings
        self.reindex_calls = 0
        self.search_calls: list[tuple] = []
        self.write_calls: list[tuple[str, str]] = []
        self.delete_calls: list[str] = []
        self.rename_calls: list[tuple[str, str]] = []
        self.tree_calls: list[tuple] = []
        self.capture_calls: list[dict] = []
        self.docs = {"wiki/page.md": "document body"}
        self.indexed_hashes: dict[str, str] = {}
        self.graph_calls = 0
        self.queue_calls = 0
        self.queue = {"queue": [], "counts": {}}
        self.search_results = [DummySearchResult("wiki/page.md", "0", 0.91, "result context")]
        DummyKnowledgeIndex.last_instance = self

    def reindex(self):
        self.reindex_calls += 1
        self.indexed_hashes = self.doc_hashes()
        return {"changed": 1, "removed": 0, "total_files": 1}

    def search(self, query, top_k=None, include_inactive=False, path_prefix=None):
        self.search_calls.append((query, top_k, include_inactive, path_prefix))
        return self.search_results

    def read_doc(self, path):
        if ".." in path.split("/") or not path.endswith(".md"):
            raise ValueError("hidden paths and traversal segments are not allowed")
        if path not in self.docs:
            raise FileNotFoundError(path)
        return {"path": path, "content": self.docs[path]}

    def list_docs(self):
        return sorted(self.docs)

    def doc_hashes(self):
        return {path: hashlib.sha256(text.encode("utf-8")).hexdigest() for path, text in self.docs.items()}

    def note_hashes(self):
        # Like the real manifest, this only moves when a reindex runs.
        return dict(self.indexed_hashes)

    def graph(self):
        self.graph_calls += 1
        return {
            "nodes": [
                {"id": "wiki/page.md", "type": "note"},
                {"id": "wiki/other.md", "type": "note"},
                {"id": "wiki/third.md", "type": "note"},
            ],
            "edges": [
                {"source": "wiki/page.md", "type": "depends_on", "target": "wiki/other.md", "target_type": "note"},
                {"source": "wiki/third.md", "type": "owns", "target": "wiki/page.md", "target_type": "note"},
            ],
            "dangling": [],
            "counts": {"notes": 3, "entities": 0, "relations": 2},
        }

    def verification_queue(self):
        self.queue_calls += 1
        return self.queue

    def relations_for(self, path):
        return {
            "out": [{"type": "depends_on", "target": "wiki/other.md", "target_type": "note"}],
            "in": [{"type": "owns", "source": "wiki/third.md"}],
        }

    def tree(self, path_prefix=None, max_depth=None):
        self.tree_calls.append((path_prefix, max_depth))
        return {
            "path": path_prefix or "",
            "total_notes": len(self.docs),
            "tree": {"type": "dir", "name": path_prefix or "", "children": []},
        }

    def capture(self, **kwargs):
        self.capture_calls.append(kwargs)
        return {
            "status": "ok",
            "path": "investigations/flaky.md",
            "kind": "investigation",
            "note_status": "pending",
        }

    def schema_report(self):
        return {
            "schema_version": 4,
            "total_files": 1,
            "summary": {"files_with_issues": 0},
            "files": [],
            "verification": self.queue,
        }

    def write_doc(self, path, content):
        self.write_calls.append((path, content))
        self.docs[path] = content
        return {"status": "ok", "path": path}

    def edit_doc(self, path, old_text, new_text):
        self.docs[path] = self.docs[path].replace(old_text, new_text)
        return {"status": "ok", "path": path}

    def verify_doc(self, path, result, scope):
        return {"status": "ok", "path": path, "verification": {"result": result, "scope": scope}}

    def delete_doc(self, path):
        self.delete_calls.append(path)
        self.docs.pop(path, None)
        return {"status": "ok", "path": path}

    def rename_doc(self, source_path, destination_path):
        self.rename_calls.append((source_path, destination_path))
        self.docs[destination_path] = self.docs.pop(source_path, "")
        return {"status": "ok", "source_path": source_path, "destination_path": destination_path}


def settings(**overrides):
    values = dict(
        wiki_root=Path("wiki"),
        repository_root=Path("."),
        kb_root=Path("kb"),
        mcp_path="/mcp/",
        health_path="/health",
        embedding_model="all-MiniLM-L6-v2",
        min_relevance=0.35,
        staleness_days=90,
        watch_interval_seconds=0,
        resource_page_size=200,
    )
    values.update(overrides)
    return types.SimpleNamespace(**values)


def load_app_module():
    """Import kb_service.app with the index module replaced by the fake."""
    indexer_module = types.ModuleType("kb_service.indexer")
    indexer_module.KnowledgeIndex = DummyKnowledgeIndex
    sys.modules["kb_service.indexer"] = indexer_module
    sys.modules.pop("kb_service.app", None)
    return importlib.import_module("kb_service.app")


def route(app, path):
    return next(r.endpoint for r in app.routes if getattr(r, "path", None) == path)


def packet_result(source, packet, score=0.9):
    return types.SimpleNamespace(
        source_file=source,
        chunk_id="packet",
        score=score,
        context="embedding text",
        record_type="packet",
        context_packet=packet,
        metadata={},
    )


class AppTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.app_module = load_app_module()
        self.patch(self.app_module.Settings, "load", staticmethod(settings))

    def patch(self, target, name, value) -> None:
        original = target.__dict__[name] if name in getattr(target, "__dict__", {}) else getattr(target, name)
        setattr(target, name, value)
        self.addCleanup(setattr, target, name, original)

    def create_app(self, index_class=None, **kwargs):
        if index_class is not None:
            self.patch(self.app_module, "KnowledgeIndex", index_class)
        return self.app_module.create_app(**kwargs)

    @asynccontextmanager
    async def running(self, app):
        """Run the FastAPI lifespan (index worker) with an MCP client attached."""
        async with app.router.lifespan_context(app):
            async with Client(app.state.mcp) as client:
                yield client

    def run_with_client(self, app, body, *, lifespan=True):
        async def main():
            if lifespan:
                async with self.running(app) as client:
                    return await body(client)
            async with Client(app.state.mcp) as client:
                return await body(client)

        return asyncio.run(main())

    def call(self, app, name, **arguments):
        async def body(client):
            return (await client.call_tool(name, arguments)).structured_content

        return self.run_with_client(app, body, lifespan=False)


class ResourceTests(AppTestCase):
    def test_resources_list_tree_schema_and_each_note(self) -> None:
        app = self.create_app()

        async def body(client):
            resources = await client.list_resources()
            templates = await client.list_resource_templates()
            return resources, templates

        resources, templates = self.run_with_client(app, body, lifespan=False)
        by_uri = {str(resource.uri): resource.mimeType for resource in resources}
        self.assertEqual(
            by_uri,
            {
                "wiki://tree": "application/json",
                "wiki://schema": "application/json",
                "wiki://graph": "application/json",
                "wiki://verification": "application/json",
                "wiki://notes/wiki/page.md": "text/markdown",
            },
        )
        self.assertEqual([t.uriTemplate for t in templates], ["wiki://notes/{path*}"])

    def test_resources_list_during_cold_start_waits_for_the_index(self) -> None:
        release = threading.Event()

        class SlowBuiltIndex(DummyKnowledgeIndex):
            def __init__(self, settings):
                release.wait(5)
                super().__init__(settings)

        self.patch(self.app_module, "ensure_vector_store_is_safe", lambda settings: None)
        app = self.create_app(SlowBuiltIndex, defer_index_build=True)

        async def body(client):
            listing = asyncio.create_task(client.list_resources())
            await asyncio.sleep(0.1)
            self.assertFalse(listing.done(), "a cold listing waits instead of answering with no notes")
            release.set()
            return {str(r.uri) for r in await asyncio.wait_for(listing, 5)}

        self.assertIn("wiki://notes/wiki/page.md", self.run_with_client(app, body))

    def test_resources_list_on_a_fresh_index_waits_for_the_first_indexing_pass(self) -> None:
        release = threading.Event()

        class FreshIndex(DummyKnowledgeIndex):
            def __init__(self, settings):
                super().__init__(settings)
                self.indexed = {}

            def reindex(self):
                release.wait(5)
                self.indexed = dict(self.docs)
                return super().reindex()

            def list_docs(self):
                return sorted(self.indexed)

        app = self.create_app(FreshIndex)

        async def body(client):
            listing = asyncio.create_task(client.list_resources())
            await asyncio.sleep(0.1)
            self.assertFalse(listing.done(), "a listing before the first index pass waits for it")
            release.set()
            return {str(r.uri) for r in await asyncio.wait_for(listing, 5)}

        self.assertIn("wiki://notes/wiki/page.md", self.run_with_client(app, body))

    def test_note_uris_are_percent_encoded_and_readable(self) -> None:
        app = self.create_app()
        DummyKnowledgeIndex.last_instance.docs["My Note #1.md"] = "# One"

        async def body(client):
            uris = {str(r.uri) for r in await client.list_resources()}
            text = (await client.read_resource("wiki://notes/My%20Note%20%231.md"))[0].text
            return uris, text

        uris, text = self.run_with_client(app, body, lifespan=False)
        self.assertIn("wiki://notes/My%20Note%20%231.md", uris)
        self.assertEqual(text, "# One")

    def test_resources_list_is_paged(self) -> None:
        self.patch(
            self.app_module.Settings, "load", staticmethod(lambda: settings(resource_page_size=2))
        )
        app = self.create_app()
        for number in range(4):
            DummyKnowledgeIndex.last_instance.docs[f"n{number}.md"] = "# N"

        async def body(client):
            pages = []
            cursor = None
            while True:
                page = await client.list_resources_mcp(cursor=cursor)
                pages.append([str(r.uri) for r in page.resources])
                cursor = page.next_cursor
                if not cursor:
                    return pages

        pages = self.run_with_client(app, body, lifespan=False)
        self.assertEqual(len(pages[0]), 2)
        self.assertGreater(len(pages), 1)
        flat = [uri for page in pages for uri in page]
        self.assertEqual(len(flat), len(set(flat)))
        self.assertEqual(
            set(flat),
            {"wiki://tree", "wiki://schema", "wiki://graph", "wiki://verification", "wiki://notes/wiki/page.md"}
            | {f"wiki://notes/n{number}.md" for number in range(4)},
        )

    def test_note_listing_is_rebuilt_only_when_the_index_changes(self) -> None:
        app = self.create_app()
        index = DummyKnowledgeIndex.last_instance
        calls = []
        original = index.list_docs
        index.list_docs = lambda: calls.append(1) or original()

        async def body(client):
            await client.list_resources()  # primes the cache once the first pass is done
            primed = len(calls)
            await client.list_resources()
            await client.list_resources()
            unchanged = len(calls) - primed
            await client.call_tool(
                "wiki_write", {"path": "new.md", "content": "# New"}
            )
            await app.state.coordinator.request_reindex("test", wait=True)
            uris = {str(r.uri) for r in await client.list_resources()}
            return unchanged, primed, len(calls), uris

        unchanged, primed, after, uris = self.run_with_client(app, body)
        self.assertEqual(unchanged, 0)
        self.assertGreater(after, primed + unchanged)
        self.assertIn("wiki://notes/new.md", uris)

    def test_note_resource_reads_markdown(self) -> None:
        app = self.create_app()

        async def body(client):
            return (await client.read_resource("wiki://notes/wiki/page.md"))[0].text

        self.assertEqual(self.run_with_client(app, body, lifespan=False), "document body")

    def test_note_template_reads_unlisted_nested_note(self) -> None:
        app = self.create_app()
        DummyKnowledgeIndex.last_instance.docs["a/b/c.md"] = "# Deep"

        async def body(client):
            return (await client.read_resource("wiki://notes/a/b/c.md"))[0].text

        self.assertEqual(self.run_with_client(app, body, lifespan=False), "# Deep")

    def test_note_listing_follows_the_index(self) -> None:
        app = self.create_app()

        async def body(client):
            before = {str(r.uri) for r in await client.list_resources()}
            DummyKnowledgeIndex.last_instance.docs["new.md"] = "# New"
            after = {str(r.uri) for r in await client.list_resources()}
            return before, after

        before, after = self.run_with_client(app, body, lifespan=False)
        self.assertNotIn("wiki://notes/new.md", before)
        self.assertIn("wiki://notes/new.md", after)

    def test_note_resource_goes_through_index_path_checks(self) -> None:
        app = self.create_app()

        async def body(client):
            with self.assertRaises(Exception) as raised:
                await client.read_resource("wiki://notes/../../etc/passwd")
            return str(raised.exception)

        self.assertIn("not allowed", self.run_with_client(app, body, lifespan=False))

    def test_tree_and_schema_resources_are_json(self) -> None:
        app = self.create_app()

        async def body(client):
            tree = json.loads((await client.read_resource("wiki://tree"))[0].text)
            schema = json.loads((await client.read_resource("wiki://schema"))[0].text)
            return tree, schema

        tree, schema = self.run_with_client(app, body)
        self.assertEqual(tree["total_notes"], 1)
        self.assertIn("audit", schema)

    def test_graph_resource_is_json(self) -> None:
        app = self.create_app()

        async def body(client):
            return json.loads((await client.read_resource("wiki://graph"))[0].text)

        graph = self.run_with_client(app, body, lifespan=False)
        self.assertEqual(graph, DummyKnowledgeIndex.last_instance.graph())

    def test_verification_resource_and_schema_section(self) -> None:
        app = self.create_app()
        entry = {
            "path": "wiki/page.md", "kind": "decision", "status": "active",
            "reasons": ["never_verified"], "changed_anchors": [], "via": [], "verification": None,
        }
        DummyKnowledgeIndex.last_instance.queue = {"queue": [entry], "counts": {"never_verified": 1}}

        async def body(client):
            resource = json.loads((await client.read_resource("wiki://verification"))[0].text)
            await client.call_tool("wiki_schema_report", {})
            await asyncio.sleep(0.2)
            report = (await client.call_tool("wiki_schema_report", {})).structured_content
            return resource, report

        resource, report = self.run_with_client(app, body)
        self.assertEqual(resource["queue"], [entry])
        self.assertEqual(resource["counts"], {"never_verified": 1})
        self.assertIn("verification", report)
        self.assertEqual(report["verification"]["counts"], {"never_verified": 1})


class ToolTests(AppTestCase):
    def test_search_trust_includes_dependency_reason(self) -> None:
        app = self.create_app()
        dummy = DummyKnowledgeIndex.last_instance
        dummy.queue = {
            "queue": [{
                "path": "wiki/page.md", "kind": "reference", "status": "active",
                "reasons": ["dependency_changed"], "changed_anchors": [], "via": ["wiki/other.md"],
                "verification": None,
            }],
            "counts": {"dependency_changed": 1},
        }
        clean = {"kind": "reference", "summary": "S", "status": "active", "verification_required": False}
        dummy.search_results = [packet_result("wiki/page.md", dict(clean)), packet_result("wiki/x.md", dict(clean))]

        abstract = self.call(app, "wiki_search", query="q", depth="abstract")["results"]
        self.assertEqual(abstract[0]["trust"]["verification_reasons"], ["dependency_changed"])
        self.assertIs(abstract[0]["trust"]["verification_required"], True)
        self.assertEqual(abstract[1]["trust"]["verification_reasons"], [])
        self.assertIs(abstract[1]["trust"]["verification_required"], False)

        packets = self.call(app, "wiki_search", query="q", depth="packet")["results"]
        self.assertEqual(packets[0]["packet"]["verification_reasons"], ["dependency_changed"])
        self.assertIs(packets[0]["packet"]["verification_required"], True)
        self.assertNotIn("verification_reasons", packets[1]["packet"])
        self.assertEqual(dummy.queue_calls, 2)

    def test_search_returns_chunk_results_with_source(self) -> None:
        app = self.create_app()

        result = self.call(app, "wiki_search", query="query", top_k=2)

        self.assertEqual(
            result["results"],
            [{
                "record_type": "chunk",
                "source": "wiki/page.md",
                "chunk_id": "0",
                "relevance_score": 0.91,
                "context": "result context",
            }],
        )
        self.assertEqual(result["diagnostics"], {"miss": False, "minimum_relevance": 0.35})

    def test_search_relations_opt_in(self) -> None:
        app = self.create_app()
        expected = {
            "out": [{"type": "depends_on", "target": "wiki/other.md", "target_type": "note"}],
            "in": [{"type": "owns", "source": "wiki/third.md"}],
        }
        dummy = DummyKnowledgeIndex.last_instance

        plain = self.call(app, "wiki_search", query="query")
        self.assertNotIn("relations", plain["results"][0])
        self.assertEqual(dummy.graph_calls, 0)

        chunk = self.call(app, "wiki_search", query="query", relations=True)
        self.assertEqual(chunk["results"][0]["relations"], expected)
        self.assertEqual(dummy.graph_calls, 1)

        DummyKnowledgeIndex.last_instance.search_results = [
            packet_result("wiki/page.md", {"kind": "reference", "summary": "S"})
        ]
        for depth in ("abstract", "packet"):
            item = self.call(app, "wiki_search", query="query", depth=depth, relations=True)["results"][0]
            self.assertEqual(item["relations"], expected)
            self.assertNotIn("relations", item.get("packet", {}))
            without = self.call(app, "wiki_search", query="query", depth=depth)["results"][0]
            self.assertNotIn("relations", without)

    def test_search_rejects_unknown_depth(self) -> None:
        app = self.create_app()
        with self.assertRaises(ToolError):
            self.call(app, "wiki_search", query="query", depth="everything")

    def test_search_miss_is_empty_diagnostic_not_error(self) -> None:
        app = self.create_app()
        DummyKnowledgeIndex.last_instance.search_results = []

        result = self.call(app, "wiki_search", query="security secrets")

        self.assertEqual(result["results"], [])
        self.assertTrue(result["diagnostics"]["miss"])
        self.assertIn("knowledge gap", result["diagnostics"]["message"])

    def test_search_forwards_path_prefix_scope(self) -> None:
        app = self.create_app()

        result = self.call(app, "wiki_search", query="query", top_k=3, path_prefix="components")

        self.assertEqual(DummyKnowledgeIndex.last_instance.search_calls[-1], ("query", 3, False, "components"))
        self.assertEqual(result["diagnostics"]["path_prefix"], "components")

    def test_packet_results_are_compact_and_bounded(self) -> None:
        app = self.create_app()
        DummyKnowledgeIndex.last_instance.search_results = [
            packet_result(
                "components/slice-serialization.md",
                {
                    "kind": "reference",
                    "rule": "Use the focused repository contract.",
                    "summary": "S" * 1200,
                    "schema_health": "complete",
                    "key_facts": [f"Fact {index}: " + "x" * 500 for index in range(20)],
                    "evidence": [f"Evidence {index}: " + "y" * 500 for index in range(20)],
                    "raw_prose": "must never be returned",
                },
            )
        ]

        result = self.call(app, "wiki_search", query="serialization")
        item = result["results"][0]

        self.assertLess(len(json.dumps(result).encode("utf-8")), 4096)
        self.assertEqual(set(item), {"record_type", "relevance_score", "packet"})
        self.assertEqual(item["packet"]["source"], "components/slice-serialization.md")
        self.assertNotIn("raw_prose", item["packet"])

    def test_abstract_depth_returns_one_liners_with_trust(self) -> None:
        app = self.create_app()
        DummyKnowledgeIndex.last_instance.search_results = [
            packet_result(
                "components/page.md",
                {
                    "kind": "reference",
                    "rule": "Own the page contract.",
                    "status": "active",
                    "last_verified": "2026-11-12",
                    "schema_health": "complete",
                    "freshness_state": "current",
                    "evidence_state": "present",
                    "verification_required": False,
                    "summary": "S" * 2000,
                },
            )
        ]

        item = self.call(app, "wiki_search", query="page contract", depth="abstract")["results"][0]

        self.assertEqual(
            item,
            {
                "record_type": "packet",
                "source": "components/page.md",
                "kind": "reference",
                "relevance_score": 0.9,
                "abstract": "Own the page contract.",
                "trust": {
                    "status": "active",
                    "last_verified": "2026-11-12",
                    "schema_health": "complete",
                    "freshness_state": "current",
                    "evidence_state": "present",
                    "verification_required": False,
                    "verification_reasons": [],
                },
            },
        )

    def test_abstract_trust_requires_verification_unless_active_and_verified(self) -> None:
        app = self.create_app()
        cases = [
            {"status": "pending", "verification_required": False},
            {"status": None, "verification_required": False},
            {"status": "active"},
            {"status": "active", "verification_required": "false"},
            {"status": "active", "verification_required": False, "needs_verification": True},
        ]
        for packet in cases:
            with self.subTest(packet=packet):
                DummyKnowledgeIndex.last_instance.search_results = [
                    packet_result("owner.md", {"summary": "Owner contract", **packet})
                ]
                item = self.call(app, "wiki_search", query="owner", depth="abstract")["results"][0]
                self.assertTrue(item["trust"]["verification_required"])

    def test_read_and_tree_tools(self) -> None:
        app = self.create_app()

        self.assertEqual(
            self.call(app, "wiki_read", path="wiki/page.md"),
            {"path": "wiki/page.md", "content": "document body"},
        )
        tree = self.call(app, "wiki_tree", path_prefix="components", max_depth=2)
        self.assertEqual(DummyKnowledgeIndex.last_instance.tree_calls[-1], ("components", 2))
        self.assertEqual(tree["tree"]["type"], "dir")

    def test_mutations_reindex_only_on_success(self) -> None:
        app = self.create_app()
        index = DummyKnowledgeIndex.last_instance
        mutations = [
            ("wiki_write", {"path": "owner.md", "content": "updated"}, "write_doc"),
            ("wiki_edit", {"path": "owner.md", "old_text": "a", "new_text": "b"}, "edit_doc"),
            ("wiki_verify", {"path": "owner.md", "result": "confirmed", "scope": "routes"}, "verify_doc"),
            ("wiki_delete", {"path": "owner.md"}, "delete_doc"),
            ("wiki_rename", {"source_path": "a.md", "destination_path": "b.md"}, "rename_doc"),
            ("wiki_capture", {"title": "Flaky", "context": "c", "findings": ["f"]}, "capture"),
        ]

        async def body(client):
            await asyncio.sleep(0.05)  # let the startup reindex finish
            for name, arguments, method in mutations:
                with self.subTest(tool=name):
                    before = index.reindex_calls
                    result = (await client.call_tool(name, arguments)).structured_content
                    self.assertEqual(result["status"], "ok")
                    self.assertNotIn("index_status", result)
                    self.assertNotIn("index_generation", result)
                    await asyncio.sleep(0.05)
                    self.assertEqual(index.reindex_calls, before + 1)

                    original = getattr(index, method)
                    setattr(index, method, lambda *args, **kwargs: {"status": "conflict", "reason": "x"})
                    before = index.reindex_calls
                    conflict = (await client.call_tool(name, arguments)).structured_content
                    self.assertEqual(conflict["status"], "conflict")
                    await asyncio.sleep(0.05)
                    self.assertEqual(index.reindex_calls, before)
                    setattr(index, method, original)

        self.run_with_client(app, body)

    def test_write_returns_while_a_slow_reindex_is_running(self) -> None:
        app = self.create_app()
        index = DummyKnowledgeIndex.last_instance
        started = threading.Event()
        release = threading.Event()

        async def body(client):
            await asyncio.sleep(0.05)

            def slow_reindex(*, cancel_event=None, progress_callback=None):
                started.set()
                release.wait(timeout=1)
                return {"changed": 1}

            index.reindex = slow_reindex
            result = await asyncio.wait_for(
                client.call_tool("wiki_write", {"path": "components/test.md", "content": "# Test\n"}),
                timeout=0.5,
            )
            self.assertEqual(result.structured_content["status"], "ok")
            self.assertTrue(await asyncio.to_thread(started.wait, 0.5))
            release.set()

        self.run_with_client(app, body)

    def test_schema_report_returns_immediately_and_single_flights_refresh(self) -> None:
        started = threading.Event()
        release = threading.Event()

        class SlowSchemaIndex(DummyKnowledgeIndex):
            schema_report_calls = 0

            def schema_report(self):
                SlowSchemaIndex.schema_report_calls += 1
                started.set()
                release.wait(1)
                return {"schema_version": 4, "total_files": 1, "summary": {}, "files": []}

        app = self.create_app(SlowSchemaIndex)

        async def body(client):
            first = (await client.call_tool("wiki_schema_report", {})).structured_content
            second = (await client.call_tool("wiki_schema_report", {})).structured_content
            self.assertTrue(first["audit"]["stale"])
            self.assertEqual(first["files"], [])
            self.assertEqual(second["audit"]["generation"], 1)
            self.assertTrue(await asyncio.to_thread(started.wait, 0.5))
            self.assertEqual(SlowSchemaIndex.schema_report_calls, 1)
            release.set()
            await asyncio.sleep(0.05)
            refreshed = (await client.call_tool("wiki_schema_report", {})).structured_content
            self.assertEqual(refreshed["schema_version"], 4)
            self.assertFalse(refreshed["audit"]["stale"])

        self.run_with_client(app, body)

    def test_schema_audit_refreshes_when_the_scheduled_reindex_completes(self) -> None:
        release = threading.Event()

        class QueueIndex(DummyKnowledgeIndex):
            revision = 0

            def reindex(self, *, cancel_event=None, progress_callback=None):
                if self.reindex_calls:  # the startup pass is not held
                    release.wait(1)
                    self.queue = {"queue": [{"path": "wiki/page.md", "reasons": ["uncertain"]}], "counts": {}}
                    QueueIndex.revision += 1
                return super().reindex()

            def index_revision(self):
                return str(QueueIndex.revision)

        app = self.create_app(QueueIndex)

        async def body(client):
            await asyncio.sleep(0.05)
            await client.call_tool(
                "wiki_verify", {"path": "wiki/page.md", "result": "uncertain", "scope": "routes"}
            )
            # The audit runs while the reindex is still only scheduled.
            await client.call_tool("wiki_schema_report", {})
            for _ in range(100):
                await asyncio.sleep(0.02)
                before = (await client.call_tool("wiki_schema_report", {})).structured_content
                if not before["audit"]["stale"]:
                    break
            self.assertEqual(before["verification"]["queue"], [])
            release.set()
            for _ in range(100):
                await asyncio.sleep(0.02)
                after = (await client.call_tool("wiki_schema_report", {})).structured_content
                if after["verification"]["queue"]:
                    break
            self.assertEqual([e["path"] for e in after["verification"]["queue"]], ["wiki/page.md"])

        self.run_with_client(app, body)


    def test_a_write_runs_the_schema_audit_once(self) -> None:
        class CountingIndex(DummyKnowledgeIndex):
            audits = 0
            revision = 0

            def reindex(self, *, cancel_event=None, progress_callback=None):
                if self.reindex_calls:
                    CountingIndex.revision += 1
                return super().reindex()

            def schema_report(self):
                CountingIndex.audits += 1
                return super().schema_report()

            def index_revision(self):
                return str(CountingIndex.revision)

        app = self.create_app(CountingIndex)

        async def body(client):
            await asyncio.sleep(0.05)
            await client.call_tool("wiki_schema_report", {})  # first audit
            audit = app.state.audit_coordinator
            self.assertTrue(
                await poll_until(lambda: CountingIndex.audits == 1 and not audit.snapshot()["audit"]["stale"]),
                "first audit never finished",
            )
            baseline = CountingIndex.audits
            revision = CountingIndex.revision
            await client.call_tool("wiki_write", {"path": "components/a.md", "content": "# A\n"})
            self.assertTrue(
                await poll_until(lambda: CountingIndex.revision > revision), "write was never reindexed"
            )
            self.assertTrue(
                await poll_until(
                    lambda: CountingIndex.audits > baseline
                    and audit.snapshot()["audit"]["status"] == "idle"
                    and not audit.snapshot()["audit"]["stale"]
                ),
                "audit never refreshed after the reindex",
            )
            self.assertEqual(CountingIndex.audits - baseline, 1)

        self.run_with_client(app, body)

    def test_a_write_with_a_failed_reindex_leaves_the_audit_stale_until_read(self) -> None:
        class FailingIndex(DummyKnowledgeIndex):
            audits = 0
            failing = False

            def reindex_paths(self, paths, *, cancel_event=None, progress_callback=None):
                raise RuntimeError("embedding failed")

            def reindex(self, *, cancel_event=None, progress_callback=None):
                if self.failing:
                    raise RuntimeError("embedding failed")
                return super().reindex()

            def schema_report(self):
                FailingIndex.audits += 1
                return super().schema_report()

        app = self.create_app(FailingIndex)
        self.patch(self.app_module.LOGGER, "exception", lambda *args, **kwargs: None)

        async def body(client):
            await asyncio.sleep(0.05)
            await client.call_tool("wiki_schema_report", {})
            audit = app.state.audit_coordinator
            self.assertTrue(
                await poll_until(lambda: FailingIndex.audits == 1 and not audit.snapshot()["audit"]["stale"]),
                "first audit never finished",
            )
            baseline = FailingIndex.audits
            DummyKnowledgeIndex.last_instance.failing = True
            await client.call_tool("wiki_write", {"path": "components/a.md", "content": "# A\n"})
            self.assertTrue(
                await poll_until(lambda: app.state.coordinator.snapshot()["consecutive_failures"] >= 1),
                "the reindex never failed",
            )
            snap = audit.snapshot()
            self.assertTrue(snap["audit"]["stale"])
            self.assertEqual(FailingIndex.audits, baseline, "no audit started by the write itself")
            await client.call_tool("wiki_schema_report", {})
            self.assertTrue(await poll_until(lambda: FailingIndex.audits > baseline), "read did not refresh")
            self.assertEqual(FailingIndex.audits, baseline + 1)

        self.run_with_client(app, body)


class HealthTests(AppTestCase):
    def test_deferred_build_serves_mcp_and_health_before_index_exists(self) -> None:
        release_build = threading.Event()
        build_started = threading.Event()
        probes = []

        class SlowBuiltIndex(DummyKnowledgeIndex):
            def __init__(self, settings):
                build_started.set()
                release_build.wait(5)
                super().__init__(settings)

        self.patch(self.app_module, "ensure_vector_store_is_safe", probes.append)
        app = self.create_app(SlowBuiltIndex, defer_index_build=True)
        self.assertEqual(probes, [])
        self.assertFalse(build_started.is_set())
        health = route(app, "/health")

        async def body(client):
            tools = {tool.name for tool in await client.list_tools()}
            self.assertIn("wiki_search", tools)
            self.assertEqual((await health())["status"], "starting")
            self.assertTrue(await asyncio.to_thread(build_started.wait, 2))
            self.assertEqual((await health())["status"], "starting")
            release_build.set()
            for _ in range(300):
                result = await health()
                if isinstance(result, dict) and result["status"] == "ok":
                    return
                await asyncio.sleep(0.02)
            self.fail("health never became ok")

        self.run_with_client(app, body)
        self.assertEqual(len(probes), 1)

    def test_deferred_build_failure_reports_degraded_and_clear_tool_error(self) -> None:
        class BrokenIndex:
            def __init__(self, settings):
                raise RuntimeError("model download failed")

        self.patch(self.app_module, "ensure_vector_store_is_safe", lambda settings: None)
        app = self.create_app(BrokenIndex, defer_index_build=True)
        health = route(app, "/health")

        async def body(client):
            for _ in range(300):
                result = await health()
                if not isinstance(result, dict):
                    break
                await asyncio.sleep(0.02)
            else:
                self.fail("health never became degraded")
            self.assertEqual(result.status_code, 503)
            payload = json.loads(result.body)
            self.assertEqual(payload["status"], "degraded")
            self.assertIn("model download failed", payload["last_error"])
            with self.assertRaises(ToolError) as raised:
                await client.call_tool("wiki_search", {"query": "anything"})
            self.assertIn("model download failed", str(raised.exception))

        self.run_with_client(app, body)

    def test_health_reports_starting_during_long_initial_index(self) -> None:
        release = threading.Event()

        class SlowStartingIndex(DummyKnowledgeIndex):
            def reindex(self, *, cancel_event=None, progress_callback=None):
                while not release.is_set() and not (cancel_event and cancel_event.is_set()):
                    time.sleep(0.01)
                return {"changed": 1}

        app = self.create_app(SlowStartingIndex)

        async def body(client):
            result = await route(app, "/health")()
            self.assertEqual((result["status"], result["mcp"]), ("starting", "running"))
            release.set()

        self.run_with_client(app, body)

    def test_version_endpoint_exposes_compatibility_contract(self) -> None:
        app = self.create_app()
        result = asyncio.run(route(app, "/version")())
        self.assertEqual(result["index_schema_version"], 9)
        self.assertEqual(result["mcp_tool_contract_version"], 11)


class ChangeTests(AppTestCase):
    async def changes(self, app, since=None, epoch=None):
        kwargs = {} if since is None else {"since": since, "epoch": epoch}
        return await route(app, "/changes")(**kwargs)

    async def wait_for_seq(self, app, after, epoch):
        for _ in range(300):
            result = await self.changes(app, after, epoch)
            if result["seq"] > after:
                return result
            await asyncio.sleep(0.02)
        self.fail("no change was recorded")

    async def baseline(self, app):
        for _ in range(300):
            if app.state.coordinator.snapshot()["last_success_utc"]:
                break
            await asyncio.sleep(0.02)
        first = await self.changes(app)
        return first["epoch"], first["seq"]

    def test_changes_endpoint_starts_empty_and_resets_unknown_epoch(self) -> None:
        app = self.create_app()

        async def body(client):
            _, seq = await self.baseline(app)
            result = await self.changes(app)
            self.assertTrue(result["reset"])
            self.assertTrue(result["epoch"])
            self.assertIsInstance(result["seq"], int)
            self.assertEqual(result["events"], [])
            self.assertEqual(seq, result["seq"])

        self.run_with_client(app, body)

    def test_write_records_created_after_reindex(self) -> None:
        app = self.create_app()

        async def body(client):
            epoch, seq = await self.baseline(app)
            await client.call_tool("wiki_write", {"path": "new.md", "content": "# New"})
            result = await self.wait_for_seq(app, seq, epoch)
            self.assertFalse(result["reset"])
            self.assertEqual(
                [{k: e[k] for k in ("kind", "path", "uri")} for e in result["events"]],
                [{"kind": "created", "path": "new.md", "uri": "wiki://notes/new.md"}],
            )

        self.run_with_client(app, body)

    def test_edit_records_updated(self) -> None:
        app = self.create_app()

        async def body(client):
            epoch, seq = await self.baseline(app)
            await client.call_tool(
                "wiki_edit", {"path": "wiki/page.md", "old_text": "document", "new_text": "edited"}
            )
            result = await self.wait_for_seq(app, seq, epoch)
            self.assertEqual([(e["kind"], e["path"]) for e in result["events"]], [("updated", "wiki/page.md")])

        self.run_with_client(app, body)

    def test_rename_records_delete_and_create(self) -> None:
        app = self.create_app()

        async def body(client):
            epoch, seq = await self.baseline(app)
            await client.call_tool(
                "wiki_rename", {"source_path": "wiki/page.md", "destination_path": "moved.md"}
            )
            result = await self.wait_for_seq(app, seq, epoch)
            self.assertEqual(
                sorted((e["kind"], e["path"]) for e in result["events"]),
                [("created", "moved.md"), ("deleted", "wiki/page.md")],
            )

        self.run_with_client(app, body)

    def test_watcher_driven_reindex_records_changes(self) -> None:
        app = self.create_app()

        async def body(client):
            epoch, seq = await self.baseline(app)
            DummyKnowledgeIndex.last_instance.docs["wiki/page.md"] = "changed out of band"
            await app.state.coordinator.request_reindex("watcher", paths={"wiki/page.md"})
            result = await self.changes(app, seq, epoch)
            self.assertEqual([(e["kind"], e["path"]) for e in result["events"]], [("updated", "wiki/page.md")])

        self.run_with_client(app, body)

    def test_failed_reindex_records_nothing(self) -> None:
        class FlakyIndex(DummyKnowledgeIndex):
            fail_next = False

            def reindex(self):
                if self.fail_next:
                    self.fail_next = False
                    raise RuntimeError("embedding failed")
                return super().reindex()

        app = self.create_app(FlakyIndex)
        self.patch(self.app_module.LOGGER, "exception", lambda *args, **kwargs: None)

        async def body(client):
            epoch, seq = await self.baseline(app)
            index = DummyKnowledgeIndex.last_instance
            index.docs["wiki/page.md"] = "changed"
            index.fail_next = True
            failed = await app.state.coordinator.request_reindex("test")
            self.assertEqual(failed["status"], "error")
            self.assertEqual((await self.changes(app, seq, epoch))["events"], [])
            await app.state.coordinator.request_reindex("test")
            result = await self.changes(app, seq, epoch)
            self.assertEqual([(e["kind"], e["path"]) for e in result["events"]], [("updated", "wiki/page.md")])

        self.run_with_client(app, body)

    def test_index_without_note_hashes_records_nothing(self) -> None:
        class PlainIndex(DummyKnowledgeIndex):
            def __getattribute__(self, name):
                if name == "note_hashes":
                    raise AttributeError(name)
                return super().__getattribute__(name)

        app = self.create_app(PlainIndex)

        async def body(client):
            self.assertFalse(hasattr(DummyKnowledgeIndex.last_instance, "note_hashes"))
            epoch, seq = await self.baseline(app)
            DummyKnowledgeIndex.last_instance.docs["wiki/page.md"] = "changed"
            result = await app.state.coordinator.request_reindex("test")
            self.assertEqual(result["status"], "ok")
            self.assertEqual((await self.changes(app, seq, epoch))["events"], [])

        self.run_with_client(app, body)


class SignatureIndex(DummyKnowledgeIndex):
    """An index whose wiki files never change, so only HEAD moves can reindex."""

    def wiki_signature(self):
        return {"wiki/page.md": [1, 1]}


class HeadWatchTests(AppTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.heads: list[str | None] = []
        self.head_reads = 0

        def read_head(root):
            self.head_reads += 1
            return self.heads[-1] if self.heads else None

        self.patch(self.app_module, "read_head_commit", read_head)

    def run_watched(self, interval, body):
        self.patch(
            self.app_module.Settings,
            "load",
            staticmethod(lambda: settings(watch_interval_seconds=interval)),
        )
        app = self.create_app(SignatureIndex)

        async def main():
            async with app.router.lifespan_context(app):
                for _ in range(300):
                    if app.state.coordinator.snapshot()["last_success_utc"]:
                        break
                    await asyncio.sleep(0.01)
                await body(app, DummyKnowledgeIndex.last_instance)

        asyncio.run(main())

    async def wait_until(self, condition, timeout=5.0):
        """Poll until ``condition()`` holds; returns whether it did within the timeout."""
        deadline = time.monotonic() + timeout
        while not condition():
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.005)
        return True

    async def observe(self, reads=4):
        """Wait until the watcher has made ``reads`` more HEAD reads, so a negative assertion
        runs after it had the chance to act (each read is followed by the reindex request)."""
        start = self.head_reads
        # +1: the read that follows has to start, so the previous iteration fully finished.
        self.assertTrue(
            await self.wait_until(lambda: self.head_reads >= start + reads + 1),
            "watcher did not keep polling HEAD",
        )

    def test_head_move_requests_one_full_reindex(self) -> None:
        self.heads.append("a" * 40)

        async def body(app, index):
            await self.observe()
            self.assertEqual(index.reindex_calls, 1, "startup pass only while HEAD is still")
            self.heads.append("b" * 40)
            self.assertTrue(
                await self.wait_until(lambda: index.reindex_calls >= 2), "HEAD move never reindexed"
            )
            await self.observe()
            self.assertEqual(index.reindex_calls, 2, "one pass per move")

        self.run_watched(0.01, body)

    def test_head_read_at_startup_is_the_baseline(self) -> None:
        self.heads.append("a" * 40)

        async def body(app, index):
            # The first watcher read equals the startup read: no extra pass.
            await self.observe(reads=1)
            self.assertEqual(index.reindex_calls, 1)

        self.run_watched(0.01, body)

    def test_not_a_git_checkout_never_requests(self) -> None:
        async def body(app, index):
            await self.observe()
            self.assertEqual(index.reindex_calls, 1)
            self.assertGreater(self.head_reads, 1)

        self.run_watched(0.01, body)

    def test_unreadable_head_keeps_the_last_seen_value(self) -> None:
        self.heads.append("a" * 40)

        async def body(app, index):
            await self.observe()
            self.heads.append(None)
            await self.observe()
            self.heads.append("a" * 40)
            await self.observe()
            self.assertEqual(index.reindex_calls, 1)

        self.run_watched(0.01, body)

    def test_disabled_watcher_reads_no_head(self) -> None:
        self.heads.append("a" * 40)

        async def body(app, index):
            await asyncio.sleep(0.05)
            self.heads.append("b" * 40)
            await asyncio.sleep(0.05)
            self.assertEqual(self.head_reads, 0)
            self.assertEqual(index.reindex_calls, 1)

        self.run_watched(0, body)


class HelperTests(unittest.TestCase):
    def setUp(self) -> None:
        self.app_module = load_app_module()

    def test_signature_changes_reports_added_modified_and_removed(self) -> None:
        previous = {"a.md": [1, 10], "b.md": [2, 20], "c.md": [3, 30]}
        current = {"a.md": [1, 10], "b.md": [9, 25], "d.md": [4, 40]}
        self.assertEqual(self.app_module.signature_changes(previous, current), {"b.md", "c.md", "d.md"})
        self.assertEqual(self.app_module.signature_changes(current, current), set())

    def test_compact_packet_keeps_capability_decision_fields(self) -> None:
        packet = self.app_module.compact_context_packet(
            {
                "kind": "reference",
                "capability_contract": ["Typed inputs produce typed render models."],
                "architecture_boundaries": ["Foundation owns rendering mechanics."],
                "acceptance_verification": ["Run ComponentRenderingContractTests."],
                "has_open_questions": True,
            }
        )
        for field in ("capability_contract", "architecture_boundaries", "acceptance_verification"):
            self.assertIn(field, packet)
        self.assertTrue(packet["has_open_questions"])

    def test_health_status_thresholds(self) -> None:
        healthy = {"last_success_utc": "2026-07-18T00:00:00+00:00", "consecutive_failures": 1}
        starting = {"last_success_utc": "", "consecutive_failures": 0, "indexing_state": "indexing", "last_error": ""}
        self.assertTrue(self.app_module.service_is_healthy(healthy, True))
        self.assertFalse(self.app_module.service_is_healthy({**healthy, "consecutive_failures": 2}, True))
        self.assertFalse(self.app_module.service_is_healthy(healthy, False))
        self.assertEqual(self.app_module.health_status(starting, True), ("starting", 200))


class IndexMutationCoordinatorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.app_module = load_app_module()

    def test_overlapping_requests_are_serialized_and_coalesced(self) -> None:
        class BlockingIndex:
            def __init__(self):
                self.calls = 0
                self.active = 0
                self.max_active = 0
                self.lock = Lock()

            def reindex(self):
                with self.lock:
                    self.calls += 1
                    self.active += 1
                    self.max_active = max(self.max_active, self.active)
                time.sleep(0.04)
                with self.lock:
                    self.active -= 1
                return {"changed": 0}

        async def run_test():
            index = BlockingIndex()
            coordinator = self.app_module.IndexMutationCoordinator(index)
            coordinator.start()
            results = await asyncio.gather(*(coordinator.request_reindex(f"r{n}") for n in range(8)))
            await coordinator.stop()
            self.assertTrue(all(result["status"] == "ok" for result in results))
            self.assertEqual(index.max_active, 1)
            self.assertLessEqual(index.calls, 2)

        asyncio.run(run_test())

    def test_targeted_work_runs_off_event_loop(self) -> None:
        class SlowTargetedIndex:
            def __init__(self):
                self.paths = []

            def reindex_paths(self, paths, *, cancel_event=None, progress_callback=None):
                self.paths.append(set(paths))
                time.sleep(0.05)
                progress_callback(1, 1)
                return {"changed": 1}

        async def run_test():
            index = SlowTargetedIndex()
            coordinator = self.app_module.IndexMutationCoordinator(index)
            coordinator.start()
            request = asyncio.create_task(coordinator.request_reindex("write", paths={"b.md", "a.md"}))
            await asyncio.sleep(0.01)
            self.assertFalse(request.done())
            self.assertEqual(coordinator.snapshot()["indexing_state"], "indexing")
            result = await request
            await coordinator.stop()
            self.assertEqual(result["status"], "ok")
            self.assertEqual(index.paths, [{"a.md", "b.md"}])

        asyncio.run(run_test())

    def test_revision_change_without_note_change_records_a_verification_refresh(self) -> None:
        class RevisionIndex:
            def __init__(self):
                self.revision = "r1"
                self.hashes = {"a.md": "h1"}
                self.next = None  # (revision, hashes) the next pass stores

            def reindex(self):
                if self.next is not None:
                    self.revision, self.hashes = self.next
                    self.next = None
                return {"changed": 0}

            def note_hashes(self):
                return dict(self.hashes)

            def index_revision(self):
                return self.revision

        async def run_test():
            index = RevisionIndex()
            coordinator = self.app_module.IndexMutationCoordinator(index)
            coordinator.start()
            await coordinator.request_reindex("startup")
            same = coordinator.change_log.since(0, coordinator.change_log.epoch)
            index.next = ("r2", {"a.md": "h1"})  # e.g. a HEAD move changed a queue reason
            await coordinator.request_reindex("head")
            moved = coordinator.change_log.since(same["seq"], coordinator.change_log.epoch)
            index.next = ("r3", {"a.md": "h2"})
            await coordinator.request_reindex("edit")
            edited = coordinator.change_log.since(moved["seq"], coordinator.change_log.epoch)
            await coordinator.stop()
            self.assertEqual(same["events"], [], "an unchanged revision records nothing")
            self.assertEqual(
                [{k: e[k] for k in ("kind", "path", "uri")} for e in moved["events"]],
                [{"kind": "refreshed", "path": "", "uri": "wiki://verification"}],
            )
            self.assertEqual([(e["kind"], e["path"]) for e in edited["events"]], [("updated", "a.md")])

        asyncio.run(run_test())

    def test_completion_listeners_run_after_a_successful_pass_that_changed_the_index(self) -> None:
        class RevisionIndex:
            def __init__(self):
                self.revision = "r1"
                self.fail = False

            def reindex(self):
                if self.fail:
                    raise RuntimeError("boom")
                return {"changed": 0}

            def index_revision(self):
                return self.revision

        async def run_test():
            index = RevisionIndex()
            coordinator = self.app_module.IndexMutationCoordinator(index)
            calls = []
            coordinator.add_completion_listener(lambda: calls.append(index.revision))
            coordinator.start()
            await coordinator.request_reindex("startup")
            await coordinator.request_reindex("same")
            index.revision = "r2"
            await coordinator.request_reindex("changed")
            index.fail = True
            with self.assertLogs("kb_service.app", level="ERROR"):
                await coordinator.request_reindex("failed")
            await coordinator.stop()
            self.assertEqual(calls, ["r1", "r2"])

        asyncio.run(run_test())

    def test_failure_is_observable_and_later_success_recovers(self) -> None:
        class RecoveringIndex:
            def __init__(self):
                self.calls = 0

            def reindex(self):
                self.calls += 1
                if self.calls == 1:
                    raise RuntimeError("transient index failure")
                return {"changed": 1}

        async def run_test():
            coordinator = self.app_module.IndexMutationCoordinator(RecoveringIndex())
            coordinator.start()
            with self.assertLogs("kb_service.app", level="ERROR"):
                failed = await coordinator.request_reindex("startup")
            failed_state = coordinator.snapshot()
            recovered = await coordinator.request_reindex("watcher")
            recovered_state = coordinator.snapshot()
            await coordinator.stop()
            self.assertEqual(failed["status"], "error")
            self.assertEqual(failed_state["consecutive_failures"], 1)
            self.assertEqual(recovered["status"], "ok")
            self.assertEqual(recovered_state["last_error"], "")

        asyncio.run(run_test())


if __name__ == "__main__":
    unittest.main()
