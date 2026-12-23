"""Explicit integration suite: real Chroma persistence with deterministic embeddings.

Run inside the project image; this file is intentionally excluded from the fast
fake-backed unittest discovery process.
"""

from __future__ import annotations

import hashlib
import tempfile
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


class DeterministicProvider:
    max_input_tokens = 256

    def __init__(self, _model_name: str) -> None:
        pass

    @staticmethod
    def _tokens(text: str) -> list[str]:
        return [token.strip(".,:;!?()[]{}\"'").lower() for token in text.split() if token.strip()]

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors = []
        for text in texts:
            vector = [0.0] * 256
            for token in self._tokens(text):
                slot = int.from_bytes(hashlib.sha256(token.encode("utf-8")).digest()[:2], "big") % len(vector)
                vector[slot] += 1.0
            magnitude = sum(value * value for value in vector) ** 0.5 or 1.0
            vectors.append([value / magnitude for value in vector])
        return vectors

    def token_count(self, text: str) -> int:
        return len(self._tokens(text)) + 2

    def is_ordinary_word(self, word: str) -> bool:
        return True

    def truncate_to_tokens(self, text: str, max_tokens: int) -> str:
        return " ".join(text.split()[:max_tokens])

    def split_to_token_windows(self, text: str, max_tokens: int) -> list[str]:
        words = text.split()
        return [" ".join(words[start : start + max_tokens]) for start in range(0, len(words), max_tokens)]


def note(note_id: str, title: str, terms: str, status: str = "active") -> str:
    return f"""---
id: {note_id}
kind: reference
scope: integration-test
last_verified: 2026-07-18
status: {status}
applies_to: [{note_id}]
---
# {title}
## Use this when
{terms}
## Summary
{terms} owner contract and durable behavior.
## Key facts
- {terms}
## Evidence
- generated: deterministic integration fixture
## Retrieval hints
{terms}
"""


@contextmanager
def managed_index(settings):
    from kb_service.indexer import KnowledgeIndex

    index = KnowledgeIndex(settings)
    try:
        yield index
    finally:
        # Release native mmap/SQLite handles before TemporaryDirectory cleanup,
        # which cannot remove open Chroma files on Windows.
        try:
            index.client.close()
        finally:
            index.close()  # the SQLite index store; idempotent


class RealChromaIntegrationTests(unittest.TestCase):
    @staticmethod
    def settings(root: Path, wiki: Path) -> SimpleNamespace:
        return SimpleNamespace(
            wiki_root=wiki,
            repository_root=root,
            kb_root=root / "kb",
            embedding_model="deterministic",
            chunk_tokens=40,
            top_k=3,
            min_relevance=0.35,
            merge_adjacent_window=0,
            staleness_days=90,
            evidence_max_anchors=12,
            watch_interval_seconds=0,
            health_path="/health",
            mcp_path="/mcp/",
            resource_page_size=200,
        )

    def test_interrupted_pass_and_metadata_only_update(self) -> None:
        with tempfile.TemporaryDirectory(prefix="kb-real-repair-") as temp:
            root = Path(temp)
            wiki = root / "wiki"
            wiki.mkdir()
            (root / "code.py").write_text("one\n", encoding="utf-8")

            def alpha(terms: str) -> str:
                return note("alpha", "Alpha owner", terms).replace(
                    "- generated: deterministic integration fixture", "- code.py"
                )

            def rows(index) -> dict[str, tuple]:
                got = index.collection.get(include=["documents", "metadatas", "embeddings"])
                return {
                    record_id: (document, metadata, tuple(vector))
                    for record_id, document, metadata, vector in zip(
                        got["ids"], got["documents"], got["metadatas"], got["embeddings"]
                    )
                }

            (wiki / "alpha.md").write_text(alpha("obsolete words " * 60), encoding="utf-8")
            (wiki / "zeta.md").write_text(note("zeta", "Zeta owner", "zeta"), encoding="utf-8")
            settings = self.settings(root, wiki)
            settings.embedding_batch_size = 2
            with (
                patch("kb_service.indexer.OnnxMiniLmProvider", DeterministicProvider),
                managed_index(settings) as index,
            ):
                embed = index.provider.embed
                calls = []

                def failing(texts):
                    calls.append(texts)
                    if len(calls) == 3:
                        raise RuntimeError("embedding failed")
                    return embed(texts)

                with patch.object(index.provider, "embed", failing), self.assertRaises(RuntimeError):
                    index.reindex()
                self.assertTrue(rows(index))
                (wiki / "alpha.md").write_text(alpha("alpha quartz"), encoding="utf-8")
                index.reindex()
                before = rows(index)
                self.assertFalse([row for row in before.values() if "obsolete" in row[0]])
                named = {i for r in index.store.note_records({"alpha.md", "zeta.md"}).values() for i in r["chunk_ids"]}
                self.assertEqual(set(before), named)

                # Evidence moves, the note does not: only the packet's metadata changes.
                (root / "code.py").write_text("two\n", encoding="utf-8")
                with patch.object(index.provider, "embed", side_effect=AssertionError("embedded")):
                    self.assertEqual(index.reindex()["changed"], 1)
                after = rows(index)
                self.assertEqual({i for i in after if after[i] != before[i]}, {"alpha.md::packet::0"})
                old, new = before["alpha.md::packet::0"], after["alpha.md::packet::0"]
                self.assertEqual((new[0], new[2], set(new[1])), (old[0], old[2], set(old[1])))
                packet = index.search("alpha quartz", top_k=1)[0].canonical_packet
                self.assertEqual(packet["evidence_state"], "changed_since_verification")

    def test_bundled_model_vectors_do_not_depend_on_padding(self) -> None:
        from chromadb.utils import embedding_functions

        from kb_service.embeddings import OnnxMiniLmProvider

        texts = ["short", "", *(" ".join(f"word{i}" for i in range(count)) for count in range(1, 200, 5)), "w " * 900]
        expected = [[float(value) for value in vector] for vector in embedding_functions.ONNXMiniLM_L6_V2()(texts)]
        provider = OnnxMiniLmProvider()
        self.assertEqual(provider.embed(texts), expected)
        for word, known in (("connection", True), ("setup", True), ("nginx", False), ("lokalise", False)):
            self.assertIs(provider.is_ordinary_word(word), known, word)

    def test_index_search_mutation_filtering_and_conflicts(self) -> None:
        with tempfile.TemporaryDirectory(prefix="kb-real-integration-") as temp:
            root = Path(temp)
            wiki = root / "wiki"
            wiki.mkdir()
            (wiki / "alpha.md").write_text(
                note("alpha", "Alpha owner", "alpha quartz lifecycle"), encoding="utf-8"
            )
            (wiki / "retired.md").write_text(
                note("retired", "Retired owner", "retired zephyr behavior", "deprecated"),
                encoding="utf-8",
            )
            settings = self.settings(root, wiki)

            with (
                patch("kb_service.indexer.OnnxMiniLmProvider", DeterministicProvider),
                managed_index(settings) as index,
            ):
                first = index.reindex()
                self.assertEqual(first["changed"], 2)
                unchanged_started = time.perf_counter()
                unchanged = index.reindex()
                self.assertEqual(unchanged["changed"], 0)
                self.assertLess(time.perf_counter() - unchanged_started, 2.0)
                self.assertEqual(set(index.list_docs()), {"alpha.md", "retired.md"})
                search_started = time.perf_counter()
                self.assertEqual(index.search("alpha quartz lifecycle", top_k=1)[0].source_file, "alpha.md")
                self.assertLess(time.perf_counter() - search_started, 1.0)
                self.assertEqual(index.search("retired zephyr behavior"), [])
                self.assertEqual(
                    index.search("retired zephyr behavior", include_inactive=True)[0].source_file,
                    "retired.md",
                )
                self.assertEqual(index.search("unrelated security custody telephone"), [])

                updated_text = note("alpha", "Alpha owner", "alpha quartz revised lifecycle")
                updated = index.write_doc("alpha.md", updated_text)
                self.assertEqual(updated["status"], "ok")
                changed = index.reindex()
                self.assertEqual(changed["changed"], 1)
                self.assertEqual(index.search("alpha revised lifecycle", top_k=1)[0].source_file, "alpha.md")

                self.assertEqual(index.delete_doc("retired.md")["status"], "ok")
                removed = index.reindex()
                self.assertEqual(removed["removed"], 1)
                self.assertEqual(index.list_docs(), ["alpha.md"])

    def test_real_fastapi_lifespan_health_and_fastmcp_mount(self) -> None:
        from fastapi.testclient import TestClient
        from kb_service.app import create_app
        from kb_service.contract import INDEX_SCHEMA_VERSION, MCP_TOOL_CONTRACT_VERSION
        from kb_service.settings import Settings

        with tempfile.TemporaryDirectory(prefix="kb-real-app-") as temp:
            root = Path(temp)
            wiki = root / "wiki"
            wiki.mkdir()
            (wiki / "owner.md").write_text(
                note("owner", "Owner", "fastapi fastmcp transport lifecycle"), encoding="utf-8"
            )
            settings = self.settings(root, wiki)
            with (
                patch("kb_service.indexer.OnnxMiniLmProvider", DeterministicProvider),
                managed_index(settings) as index,
                patch("kb_service.app.KnowledgeIndex", return_value=index),
                patch.object(Settings, "load", return_value=settings),
                TestClient(create_app()) as client,
            ):
                deadline = time.monotonic() + 10
                health = client.get("/health")
                while health.json()["status"] == "starting" and time.monotonic() < deadline:
                    time.sleep(0.01)
                    health = client.get("/health")
                self.assertEqual(health.status_code, 200, health.text)
                self.assertEqual(health.json()["status"], "ok", health.text)
                version = client.get("/version").json()
                self.assertEqual(version["index_schema_version"], INDEX_SCHEMA_VERSION)
                self.assertEqual(version["mcp_tool_contract_version"], MCP_TOOL_CONTRACT_VERSION)
                self.assertTrue(any(route.path.startswith("/mcp") for route in client.app.routes))


if __name__ == "__main__":
    unittest.main(verbosity=2)
