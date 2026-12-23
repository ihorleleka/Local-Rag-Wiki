from __future__ import annotations

import importlib
import json
import os
import sqlite3
import stat
import subprocess
import sys
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date, timedelta
from pathlib import Path
from threading import Barrier
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

sys.path.insert(0, str(ROOT / "tests"))
import frontmatter as real_frontmatter  # noqa: E402  (before any test installs the fake)

from support_tmp import TemporaryDirectory  # noqa: E402
from kb_service.store import STORE_VERSION, IndexStore  # noqa: E402


class DummyCollection:
    def __init__(self):
        self.add_calls = []
        self.delete_calls = []
        self.query_calls = []
        self.update_calls = []

    def update(self, **kwargs):
        self.update_calls.append(kwargs)

    def add(self, **kwargs):
        self.add_calls.append(kwargs)
        return None

    def delete(self, **kwargs):
        self.delete_calls.append(kwargs)
        return None

    def query(self, **kwargs):
        self.query_calls.append(kwargs)
        return {}

    def get(self, **kwargs):
        return {}


class DummyClient:
    def __init__(self, path):
        self.path = path

    def get_or_create_collection(self, *args, **kwargs):
        return DummyCollection()

    def list_collections(self):
        return []


class DummyProvider:
    def __init__(self, model):
        self.model = model
        self.embed_calls = []

    def embed(self, texts):
        self.embed_calls.append(list(texts))
        return [[0.0] for _ in texts]

    @property
    def max_input_tokens(self):
        return 256

    def is_ordinary_word(self, word):
        return True

    def token_count(self, text):
        return len(text.split()) + 2

    def truncate_to_tokens(self, text, max_tokens):
        return " ".join(text.split()[:max_tokens])

    def split_to_token_windows(self, text, max_tokens):
        words = text.split()
        return [" ".join(words[start : start + max_tokens]) for start in range(0, len(words), max_tokens)]


def install_fakes():
    chromadb_module = types.ModuleType("chromadb")
    chromadb_module.PersistentClient = DummyClient
    sys.modules["chromadb"] = chromadb_module

    frontmatter_module = types.ModuleType("frontmatter")
    frontmatter_module.loads = lambda raw: types.SimpleNamespace(content=raw, metadata={})
    sys.modules["frontmatter"] = frontmatter_module

    embeddings_module = types.ModuleType("kb_service.embeddings")
    embeddings_module.OnnxMiniLmProvider = DummyProvider
    sys.modules["kb_service.embeddings"] = embeddings_module


def _yaml_frontmatter(raw: str):
    """Real YAML frontmatter parsing; the module-wide frontmatter fake ignores headers."""
    import yaml

    if not raw.startswith("---\n"):
        return types.SimpleNamespace(content=raw, metadata={})
    _, header, body = raw.split("---\n", 2)
    return types.SimpleNamespace(content=body, metadata=yaml.safe_load(header) or {})


class ContextPacketTests(unittest.TestCase):
    def setUp(self) -> None:
        install_fakes()
        sys.modules.pop("kb_service.indexer", None)
        self.indexer_module = importlib.import_module("kb_service.indexer")

    def test_reindex_stores_markdown_section_metadata(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            (wiki_root / "api.md").write_text(
                "# Product\n\n## API\n\nContract details for clients.\n",
                encoding="utf-8",
            )
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=root / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)

            result = index.reindex()

            self.assertEqual(result["changed"], 1)
            added = index.collection.add_calls[0]
            chunk_metadata = [
                metadata
                for metadata in added["metadatas"]
                if metadata["record_type"] == "chunk"
            ]
            self.assertEqual(chunk_metadata[0]["heading_path"], "Product > API")
            self.assertEqual(chunk_metadata[0]["section_id"], "section-0")
            self.assertTrue(added["documents"][0].startswith("# Product\n## API"))

    def test_unchanged_reindex_uses_hash_and_cached_evidence_without_reparsing(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            (wiki_root / "owner.md").write_text("# Owner\n\nStable contract.\n", encoding="utf-8")
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                repository_root=root,
                kb_root=root / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            index.reindex()
            embed_call_count = len(index.provider.embed_calls)

            with patch.object(indexer_frontmatter := self.indexer_module.frontmatter, "loads", side_effect=AssertionError("unchanged note was reparsed")):
                result = index.reindex()

            self.assertIsNotNone(indexer_frontmatter)
            self.assertEqual(result["changed"], 0)
            self.assertEqual(result["scanned"], 1)
            self.assertEqual(len(index.provider.embed_calls), embed_call_count)

    def test_targeted_reindex_updates_only_changed_note_and_batches_embeddings(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            for number in range(4):
                (wiki_root / f"note-{number}.md").write_text(
                    f"# Note {number}\n\n" + "content " * 50,
                    encoding="utf-8",
                )
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                repository_root=root,
                kb_root=root / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
                embedding_batch_size=3,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            index.reindex()
            self.assertTrue(index.provider.embed_calls)
            self.assertTrue(all(len(call) <= 3 for call in index.provider.embed_calls))

            index.provider.embed_calls.clear()
            (wiki_root / "note-2.md").write_text("# Note 2\n\nchanged content\n", encoding="utf-8")
            result = index.reindex_paths({"note-2.md"})

            self.assertEqual(result["mode"], "targeted")
            self.assertEqual(result["scanned"], 1)
            self.assertEqual(result["changed"], 1)
            embedded = [text for call in index.provider.embed_calls for text in call]
            self.assertTrue(embedded)
            self.assertTrue(all("Note 2" in text or "changed content" in text for text in embedded))

    def test_targeted_reindex_falls_back_when_an_evidence_anchor_depends_on_path(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            (wiki_root / "owner.md").write_text("# Owner\n", encoding="utf-8")
            (wiki_root / "consumer.md").write_text(
                "# Consumer\n\n## Evidence\n- path: wiki/owner.md\n",
                encoding="utf-8",
            )
            (wiki_root / "data.md").write_text("# Data\n", encoding="utf-8")
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                repository_root=root,
                kb_root=root / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            index.reindex()

            (wiki_root / "owner.md").write_text("# Owner\n\nchanged\n", encoding="utf-8")
            dependent = index.reindex_paths({"owner.md"})
            unrelated = index.reindex_paths({"data.md"})

            self.assertEqual(dependent["mode"], "full")
            self.assertEqual(unrelated["mode"], "targeted")

    def test_reindex_cancellation_and_progress_are_observable(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            (wiki_root / "owner.md").write_text("# Owner\n", encoding="utf-8")
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=root / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            cancel = __import__("threading").Event()
            cancel.set()
            progress = []

            with self.assertRaisesRegex(RuntimeError, "indexing cancelled"):
                index.reindex(cancel_event=cancel, progress_callback=lambda done, total: progress.append((done, total)))

            self.assertEqual(progress, [(0, 1)])

    def test_search_caps_caller_top_k_and_vector_candidate_count(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=root / "kb",
                embedding_model="dummy",
                staleness_days=90,
                top_k=8,
                max_top_k=20,
                min_relevance=0.35,
                merge_adjacent_window=0,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)

            self.assertEqual(index.search("owner contract", top_k=10_000), [])
            self.assertEqual(index.collection.query_calls[-1]["n_results"], 60)

    def test_compile_context_packet_extracts_decision_ready_fields(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = types.SimpleNamespace(
                wiki_root=Path(tmpdir) / "wiki",
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            body = """# Image Guidance

## Use this when
Image retrieval needs implementation rules.

## Decision
Return compiled context packets before raw chunks.

## Rationale
Packet results give agents decision-ready context without loading full notes.

## Consequences
Raw chunks remain available as fallback when no packet matches.

## Do
- Parse semantic sections.
- Preserve Markdown as the editable format.

## Do not
- Require agents to maintain generated packet files.

## Evidence
- src/kb_service/indexer.py

## Retrieval hints
- MCP image support contract
"""
            packet = index.compile_context_packet(
                "Image.md",
                {
                    "id": "image-guidance",
                    "kind": "decision",
                    "scope": "project-specific",
                    "last_verified": date.today().isoformat(),
                    "status": "active",
                    "applies_to": ["wiki_search", "indexer"],
                },
                body,
            )

        self.assertIsNotNone(packet)
        assert packet is not None
        self.assertEqual(packet.kind, "decision")
        self.assertEqual(packet.rule, "Return compiled context packets before raw chunks.")
        self.assertEqual(packet.schema_health, "complete")
        self.assertEqual(packet.freshness_state, "current")
        self.assertEqual(packet.evidence_state, "present")
        self.assertFalse(packet.verification_required)
        self.assertFalse(packet.needs_verification)
        self.assertEqual(packet.applies_to, ["wiki_search", "indexer"])
        self.assertEqual(packet.metadata["context_packet"]["decision"], "Return compiled context packets before raw chunks.")
        self.assertEqual(packet.metadata["context_packet"]["rationale"], "Packet results give agents decision-ready context without loading full notes.")
        self.assertIn("Parse semantic sections.", packet.do)
        self.assertIn("Require agents to maintain generated packet files.", packet.do_not)
        self.assertEqual(packet.metadata["decision"], "Return compiled context packets before raw chunks.")
        self.assertIn("MCP image support contract", packet.metadata["retrieval_hints"])
        self.assertNotIn("raw_prose", packet.metadata)
        self.assertNotIn("Raw prose:", packet.index_text)

    def test_compile_context_packet_supports_investigation_notes(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = types.SimpleNamespace(
                wiki_root=Path(tmpdir) / "wiki",
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            body = """# Flaky Retry Investigation

## Use this when
Retry storms reappear in the scheduler.

## Context
Intermittent duplicate retries under load.

## Findings
- Backoff timer was never reset after a success.
- The jitter window collapsed to zero at high concurrency.

## Eliminated approaches
- Increasing the global retry cap did not help.

## Scope and completeness
Covers the scheduler retry path only; queue consumers not audited.

## Evidence
- src/kb_service/indexer.py

## Retrieval hints
- scheduler retry backoff
"""
            packet = index.compile_context_packet(
                "investigations/flaky-retry.md",
                {
                    "id": "flaky-retry",
                    "kind": "investigation",
                    "scope": "project-specific",
                    "last_verified": date.today().isoformat(),
                    "status": "active",
                },
                body,
            )

        self.assertIsNotNone(packet)
        assert packet is not None
        self.assertEqual(packet.kind, "investigation")
        structured = packet.metadata["context_packet"]
        self.assertEqual(structured["kind"], "investigation")
        self.assertIn("Backoff timer was never reset after a success.", structured["findings"])
        self.assertEqual(structured["context"], "Intermittent duplicate retries under load.")
        self.assertIn("Increasing the global retry cap did not help.", structured["eliminated_approaches"])
        self.assertTrue(structured["scope_and_completeness"])
        self.assertEqual(packet.schema_health, "complete")
        self.assertIn("Findings:", packet.index_text)

    def test_investigation_kind_inferred_from_findings_sections(self) -> None:
        module = self.indexer_module
        kind, explicit = module._normalise_kind("", {"findings": "x"})
        self.assertEqual(kind, "investigation")
        self.assertFalse(explicit)

    def test_path_scope_helpers_restrict_to_subtree(self) -> None:
        module = self.indexer_module
        self.assertEqual(module._normalise_path_prefix("/components/"), "components")
        self.assertTrue(module._path_within_scope("components/page.md", "components"))
        self.assertFalse(module._path_within_scope("integrations/app.md", "components"))
        self.assertTrue(module._path_within_scope("components/page.md", "components/page.md"))
        self.assertFalse(module._path_within_scope("components/page.md", "components/other.md"))

    def test_capture_writes_pending_investigation_without_overwriting_repeat(self) -> None:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
                capture_dir="investigations",
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)

            result = index.capture(
                title="Flaky Retry Root Cause",
                context="Intermittent duplicate retries under load.",
                findings=["Backoff timer was never reset."],
                evidence=["src/kb_service/indexer.py"],
            )

            self.assertEqual(result["status"], "ok")
            self.assertEqual(result["path"], "investigations/flaky-retry-root-cause.md")
            self.assertEqual(result["note_status"], "pending")
            written = (wiki_root / "investigations" / "flaky-retry-root-cause.md").read_text(encoding="utf-8")
            self.assertIn("kind: investigation", written)
            self.assertIn("status: pending", written)
            self.assertNotIn("last_verified", written)
            self.assertIn("Backoff timer was never reset.", written)

            packet = index.compile_context_packet(
                "investigations/flaky-retry-root-cause.md",
                {"id": "flaky-retry-root-cause", "kind": "investigation", "status": "pending"},
                written.split("---", 2)[-1],
            )
            self.assertIsNotNone(packet)

            repeated = index.capture(
                title="Flaky Retry Root Cause",
                context="Second attempt.",
                findings=["Different finding."],
            )
            self.assertEqual(repeated["status"], "ok")
            self.assertEqual(repeated["path"], "investigations/flaky-retry-root-cause-2.md")
            self.assertIn("Different finding.", (wiki_root / repeated["path"]).read_text(encoding="utf-8"))
            self.assertIn("Backoff timer was never reset.", written)

            explicit_conflict = index.capture(
                title="Flaky Retry Root Cause",
                context="Explicit destination.",
                findings=["Must not replace."],
                path="investigations/flaky-retry-root-cause.md",
            )
            self.assertEqual(explicit_conflict["status"], "conflict")
            self.assertEqual(explicit_conflict["reason"], "destination_exists")

    def test_graph_follows_index_revision(self) -> None:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            (wiki_root / "a.md").write_text(
                "---\nrelations:\n  - depends_on: b.md\n---\n# A\n\n## Summary\n\nA.\n", encoding="utf-8"
            )
            (wiki_root / "b.md").write_text("# B\n\n## Summary\n\nB.\n", encoding="utf-8")
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            with patch.object(self.indexer_module.frontmatter, "loads", side_effect=_yaml_frontmatter):
                index.reindex()
                graph = index.graph()
                self.assertIn(
                    {"source": "a.md", "type": "depends_on", "target": "b.md", "target_type": "note"},
                    graph["edges"],
                )
                self.assertEqual(graph["dangling"], [])
                self.assertEqual(
                    index.relations_for("a.md")["out"],
                    [{"type": "depends_on", "target": "b.md", "target_type": "note"}],
                )
                self.assertEqual(
                    index.relations_for("b.md")["in"], [{"type": "depends_on", "source": "a.md"}]
                )
                self.assertIs(index.graph(), graph)
                with patch.object(index, "_read_manifest", wraps=index._read_manifest) as read_manifest:
                    self.assertIs(index.graph(), graph)
                    read_manifest.assert_not_called()

                (wiki_root / "b.md").unlink()
                index.reindex()
                self.assertEqual(
                    index.graph()["dangling"],
                    [{"source": "a.md", "type": "depends_on", "target": "b.md"}],
                )

    def test_queue_cached_per_revision(self) -> None:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            (wiki_root / "a.md").write_text("# A\n\n## Summary\n\nA.\n", encoding="utf-8")
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            with patch.object(self.indexer_module.frontmatter, "loads", side_effect=_yaml_frontmatter):
                index.reindex()
                queue = index.verification_queue()
                self.assertEqual([e["path"] for e in queue["queue"]], ["a.md"])
                self.assertEqual(queue["queue"][0]["reasons"], ["never_verified"])
                self.assertIs(index.verification_queue(), queue)
                (wiki_root / "b.md").write_text("# B\n\n## Summary\n\nB.\n", encoding="utf-8")
                index.reindex()
                fresh = index.verification_queue()
                self.assertIsNot(fresh, queue)
                self.assertEqual([e["path"] for e in fresh["queue"]], ["a.md", "b.md"])
                self.assertEqual(index.schema_report()["verification"], fresh)

    def test_tree_reports_navigable_structure_from_manifest(self) -> None:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            (wiki_root / "components").mkdir(parents=True)
            (wiki_root / "index.md").write_text("# Index\n\n## Summary\n\nMap.\n", encoding="utf-8")
            (wiki_root / "components" / "page.md").write_text(
                "# Page\n\n## Summary\n\nPage contract.\n", encoding="utf-8"
            )
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            index.reindex()

            full = index.tree()
            self.assertEqual(full["total_notes"], 2)
            top_level = {child["name"]: child for child in full["tree"]["children"]}
            self.assertIn("components", top_level)
            self.assertEqual(top_level["components"]["type"], "dir")

            scoped = index.tree(path_prefix="components")
            self.assertEqual(scoped["total_notes"], 1)
            scoped_notes = [c for c in scoped["tree"]["children"] if c["type"] == "note"]
            self.assertEqual(scoped_notes[0]["path"], "components/page.md")

    def test_compile_context_packet_supports_reference_notes(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = types.SimpleNamespace(
                wiki_root=Path(tmpdir) / "wiki",
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            body = """# Wiki Vocabulary

## Use this when
Agents need to understand wiki note taxonomy.

## Summary
Reference notes store durable facts that are useful for retrieval but are not rules.

## Key facts
- A reference note can describe concepts, fields, or API shapes.
- It should not force Do or Do not sections.

## Evidence
- README.md

## Retrieval hints
- wiki note kind reference packet
"""
            packet = index.compile_context_packet(
                "Vocabulary.md",
                {
                    "id": "wiki-vocabulary",
                    "kind": "reference",
                    "scope": "general",
                    "last_verified": date.today().isoformat(),
                    "status": "active",
                    "applies_to": ["wiki"],
                },
                body,
            )

        self.assertIsNotNone(packet)
        assert packet is not None
        self.assertEqual(packet.kind, "reference")
        self.assertEqual(packet.schema_health, "complete")
        self.assertEqual(packet.freshness_state, "current")
        self.assertEqual(packet.evidence_state, "present")
        self.assertFalse(packet.verification_required)
        self.assertEqual(packet.rule, "Reference notes store durable facts that are useful for retrieval but are not rules.")
        self.assertIn("A reference note can describe concepts, fields, or API shapes.", packet.metadata["key_facts"])
        self.assertEqual(packet.gaps, [])

    def test_compile_context_packet_flags_missing_or_stale_verification(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = types.SimpleNamespace(
                wiki_root=Path(tmpdir) / "wiki",
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            body = """## Decision
Verify stale notes before applying them.

## Do
- Check current code.

## Evidence
- README.md
"""
            packet = index.compile_context_packet(
                "Stale.md",
                {"last_verified": (date.today() - timedelta(days=91)).isoformat()},
                body,
            )

        self.assertIsNotNone(packet)
        assert packet is not None
        self.assertEqual(packet.schema_health, "incomplete")
        self.assertEqual(packet.freshness_state, "stale")
        self.assertEqual(packet.evidence_state, "present")
        self.assertTrue(packet.verification_required)
        self.assertTrue(packet.needs_verification)
        self.assertIn("last_verified exceeds staleness threshold", packet.gaps)

    def test_trust_fields_report_schema_freshness_and_evidence_independently(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = types.SimpleNamespace(
                wiki_root=Path(tmpdir) / "wiki",
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            body = """# Ownership Vocabulary

## Terms
- Owner note: the canonical note for a capability.

## Aliases
- canonical home

## Retrieval hints
- converter ownership
"""
            packet = index.compile_context_packet(
                "Ownership.md",
                {
                    "id": "ownership",
                    "kind": "glossary",
                    "status": "active",
                    "last_verified": "not-a-date",
                },
                body,
            )

        self.assertIsNotNone(packet)
        assert packet is not None
        self.assertEqual(packet.schema_health, "complete")
        self.assertEqual(packet.freshness_state, "unknown")
        # A glossary has no Evidence section to fill in; the bad date is its only gap.
        self.assertEqual(packet.evidence_state, "not_required")
        self.assertTrue(packet.verification_required)
        self.assertEqual(packet.gaps, [])

    REFERENCE_BODY = """# Owner

## Use this when
Changing the owner.

## Summary
The owner contract.

## Key facts
- One fact.

## Evidence
- README.md

## Retrieval hints
- owner contract
"""

    def compile_reference(self, metadata: dict, evidence_report=None):
        with TemporaryDirectory() as tmpdir:
            settings = types.SimpleNamespace(
                wiki_root=Path(tmpdir) / "wiki",
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            return index.compile_context_packet(
                "Owner.md",
                {"id": "owner", "kind": "reference", "status": "active", **metadata},
                self.REFERENCE_BODY,
                evidence_report,
            )

    def test_age_only_requires_verification_for_rule_and_decision_kinds(self) -> None:
        old = (date.today() - timedelta(days=400)).isoformat()
        packet = self.compile_reference({"last_verified": old})
        assert packet is not None
        self.assertEqual(packet.freshness_state, "stale")
        self.assertFalse(packet.verification_required)
        self.assertEqual(packet.gaps, [])

    def test_changed_evidence_is_an_audit_hint_not_a_verification_failure(self) -> None:
        from kb_service.evidence import EvidenceAnchor, EvidenceReport

        anchor = EvidenceAnchor("README.md", "path", "README.md", "", True, "new", "clean")
        report = EvidenceReport(1, (anchor,), changed_targets=("README.md",))
        packet = self.compile_reference({"last_verified": date.today().isoformat()}, report)
        assert packet is not None
        self.assertEqual(packet.evidence_state, "changed_since_verification")
        self.assertFalse(packet.verification_required)
        self.assertEqual(packet.gaps, [])
        self.assertIn("changed: README.md", packet.metadata["evidence_issues"])

    def test_pending_notes_require_verification_and_report_overdue_age(self) -> None:
        fresh = self.compile_reference({"status": "pending", "captured": date.today().isoformat()})
        overdue = self.compile_reference(
            {"status": "pending", "captured": (date.today() - timedelta(days=10)).isoformat()}
        )
        assert fresh is not None and overdue is not None
        self.assertTrue(fresh.verification_required)
        self.assertEqual(fresh.gaps, ["pending candidate; not verified"])
        self.assertTrue(overdue.verification_required)
        self.assertEqual(overdue.gaps, ["pending for 10 days; verify and promote or delete it"])

    def test_packet_embedding_keeps_routing_fields_inside_token_budget(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = types.SimpleNamespace(
                wiki_root=Path(tmpdir) / "wiki",
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            body = f"""# Hero Converter Ownership

## Use this when
{"hero conversion routing " * 80}

## Summary
The Hero owner converts Hero content into rendering models.

## Key facts
{chr(10).join(f"- Long fact {item} " + "detail " * 40 for item in range(20))}

## Evidence
{chr(10).join(f"- src/evidence/{item}.cs" for item in range(50))}

## Retrieval hints
- HERO_CONVERTER_QUERY_MARKER
- hero converter owner
"""
            packet = index.compile_context_packet(
                "components/hero.md",
                {"id": "hero-owner", "applies_to": ["HeroConverter", "component rendering"]},
                body,
            )

        self.assertIsNotNone(packet)
        assert packet is not None
        self.assertLessEqual(index.provider.token_count(packet.index_text), 240)
        self.assertIn("HERO_CONVERTER_QUERY_MARKER", packet.index_text)
        self.assertIn("Applies to: HeroConverter", packet.index_text)
        self.assertLess(packet.index_text.index("Retrieval hints:"), packet.index_text.index("Primary contract:"))
        self.assertNotIn("Evidence:", packet.index_text)

    def test_capability_fixtures_expose_extended_contract_fields(self) -> None:
        source, title = "components/component-rendering-core.md", "Component Rendering Core"
        with TemporaryDirectory() as tmpdir:
            settings = types.SimpleNamespace(
                wiki_root=Path(tmpdir) / "wiki",
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            body = f"""# {title}

## Use this when
Changing capability behavior or ownership.

## Summary
This capability has a typed delivery contract.

## Key facts
- The capability has one owner.

## Capability contract
- Inputs produce deterministic typed outputs.

## Behavior model
- Invalid input returns a deterministic failure.

## Interaction model
- Callers invoke the owner through its public contract.

## Architecture boundaries
- Foundation owns reusable mechanics; features own concrete behavior.

## Data and integration contracts
- External messages remain backward compatible.

## Quality attributes
- Rendering remains observable and reliable.

## Acceptance and verification
- Run focused capability contract tests.

## Reconstruction guidance
- Rebuild the contract before adapters.

## Open questions
- Production hardening needs confirmation.

## Evidence
- src/Capability.cs

## Retrieval hints
- capability owner contract
"""
            packet = index.compile_context_packet(
                source,
                {"kind": "reference", "last_verified": date.today().isoformat()},
                body,
            )

            self.assertIsNotNone(packet)
            assert packet is not None
            structured = packet.metadata["context_packet"]
            self.assertEqual(structured["capability_contract"], ["Inputs produce deterministic typed outputs."])
            self.assertEqual(
                structured["architecture_boundaries"],
                ["Foundation owns reusable mechanics; features own concrete behavior."],
            )
            self.assertEqual(
                structured["acceptance_verification"],
                ["Run focused capability contract tests."],
            )
            self.assertTrue(structured["has_open_questions"])
            self.assertIn("Capability contract:", packet.index_text)

    def test_schema_report_requires_core_sections_only_for_capability_shape(self) -> None:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            (wiki_root / "Partial.md").write_text(
                """# Partial capability

## Summary
Partial behavior.

## Key facts
- One fact.

## Behavior model
- One behavior.

## Evidence
- src/Partial.cs

## Retrieval hints
- partial capability
""",
                encoding="utf-8",
            )
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            audited = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(audited.close)
            report = audited.schema_report()

        entry = report["files"][0]
        self.assertTrue(entry["capability_specification"])
        self.assertEqual(
            entry["missing_capability_sections"],
            ["Capability contract", "Architecture boundaries", "Acceptance and verification"],
        )
        self.assertEqual(
            sum(issue["code"] == "missing_capability_section" for issue in entry["issues"]),
            3,
        )

    def test_schema_report_compares_evidence_with_the_accepted_manifest_snapshot(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            (wiki_root / "Current.md").write_text(
                """# Current

## Summary
Current behavior.

## Key facts
- One fact.

## Evidence
- README.md

## Retrieval hints
- current behavior
""",
                encoding="utf-8",
            )
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=root / "kb",
                repository_root=root,
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            accepted_snapshot = {
                "path:README.md#": {
                    "kind": "path",
                    "target": "README.md",
                    "locator": "",
                    "exists": True,
                    "identity": "accepted",
                    "working_tree_state": "modified_or_untracked",
                }
            }
            index._write_manifest(
                {"files": {"Current.md": {"evidence_snapshot": accepted_snapshot}}}
            )

            with patch.object(self.indexer_module, "EvidenceInspector") as inspector_type:
                inspector_type.return_value.inspect.return_value = (
                    self.indexer_module.declared_evidence_report(["README.md"])
                )
                index.schema_report()

            inspector_type.return_value.inspect.assert_called_once_with(
                ["README.md"],
                accepted_snapshot,
            )

    def test_schema_report_flags_legacy_schema_and_link_gaps(self) -> None:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            (wiki_root / "Legacy.md").write_text(
                """# Legacy

## Decision
Use typed packets.

## Evidence
- [[Missing]]
""",
                encoding="utf-8",
            )
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            report = index.schema_report()

        self.assertEqual(report["schema_version"], self.indexer_module.INDEX_SCHEMA_VERSION)
        self.assertEqual(report["total_files"], 1)
        self.assertEqual(report["summary"]["packet_files"], 1)
        self.assertEqual(report["summary"]["files_with_issues"], 1)
        entry = report["files"][0]
        self.assertEqual(entry["source_file"], "Legacy.md")
        self.assertEqual(entry["kind"], "decision")
        self.assertFalse(entry["explicit_kind"])
        self.assertTrue(entry["packet_compiled"])
        self.assertIn("Missing", entry["broken_links"])
        issue_codes = {issue["code"] for issue in entry["issues"]}
        self.assertIn("missing_or_invalid_kind", issue_codes)
        self.assertIn("missing_last_verified", issue_codes)
        self.assertIn("broken_wiki_link", issue_codes)

    def _schema_report_for(self, notes: dict[str, str]) -> dict:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            for name, text in notes.items():
                (wiki_root / name).write_text(text, encoding="utf-8")
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            with patch.object(self.indexer_module.frontmatter, "loads", side_effect=_yaml_frontmatter):
                return index.schema_report()

    def test_schema_report_flags_relation_problems(self) -> None:
        report = self._schema_report_for(
            {
                "a.md": (
                    "---\nid: a\nkind: decision\nstatus: active\napplies_to: [sso]\n"
                    "relations:\n  - depends_on: b\n  - owns: sso\n  - affects: missing.md\n"
                    "  - implements: a.md\n  - relies_on: b.md\n---\n\n## Decision\nUse it.\n"
                ),
                "b.md": "---\nid: b\nkind: decision\nstatus: active\n---\n\n## Decision\nUse it.\n",
            }
        )
        files = {f["source_file"]: f for f in report["files"]}
        a_issues = {i["code"]: i["message"] for i in files["a.md"]["issues"]}
        self.assertIn("dangling_relation", a_issues)
        self.assertIn("missing.md", a_issues["dangling_relation"])
        self.assertIn("self_relation", a_issues)
        self.assertIn("unknown_relation_type", a_issues)
        self.assertEqual(files["a.md"]["broken_relations"], ["missing.md"])
        self.assertEqual(len(files["a.md"]["relations"]), 4)
        self.assertEqual(files["b.md"]["relations"], [])
        relation_codes = {"malformed_relations", "unknown_relation_type", "dangling_relation", "self_relation"}
        self.assertFalse(relation_codes & {i["code"] for i in files["b.md"]["issues"]})
        self.assertEqual(report["summary"]["relation_count"], 4)

    def test_schema_report_malformed_relations_do_not_break_the_note(self) -> None:
        report = self._schema_report_for(
            {
                "a.md": "---\nid: a\nkind: decision\nstatus: active\nrelations: sso\n---\n\n## Decision\nUse it.\n",
            }
        )
        entry = report["files"][0]
        codes = [i["code"] for i in entry["issues"]]
        self.assertEqual(codes.count("malformed_relations"), 1)
        self.assertTrue(entry["packet_compiled"])
        self.assertEqual(report["summary"]["relation_count"], 0)

    def test_schema_report_tracks_pending_age_stale_rules_and_info_hints(self) -> None:
        from kb_service.evidence import EvidenceAnchor, EvidenceReport

        overdue = (date.today() - timedelta(days=30)).isoformat()
        old = (date.today() - timedelta(days=400)).isoformat()
        notes = {
            "Pending.md": f"---\nid: pending\nkind: reference\nstatus: pending\ncaptured: {overdue}\n---\n",
            "Rule.md": f"---\nid: rule\nkind: rule\nstatus: active\nlast_verified: {old}\n---\n",
            "Reference.md": f"---\nid: reference\nkind: reference\nstatus: active\nlast_verified: {old}\n---\n",
        }
        sections = {
            "Pending.md": ContextPacketTests.REFERENCE_BODY,
            "Reference.md": ContextPacketTests.REFERENCE_BODY,
            "Rule.md": "# Rule\n\n## Use this when\nAlways.\n\n## Rule\nDo it.\n\n## Do\n- It.\n\n"
            "## Do not\n- Skip it.\n\n## Evidence\n- README.md\n\n## Retrieval hints\n- rule\n",
        }
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            for name, header in notes.items():
                (wiki_root / name).write_text(header + sections[name], encoding="utf-8")
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            anchor = EvidenceAnchor("README.md", "path", "README.md", "", True, "new", "clean")
            changed = EvidenceReport(1, (anchor,), changed_targets=("README.md",))
            def parse_frontmatter(raw: str):
                _, header, body = raw.split("---\n", 2)
                metadata = dict(line.split(": ", 1) for line in header.strip().splitlines())
                return types.SimpleNamespace(content=body, metadata=metadata)

            with (
                patch.object(self.indexer_module, "EvidenceInspector") as inspector_type,
                patch.object(self.indexer_module.frontmatter, "loads", side_effect=parse_frontmatter),
            ):
                inspector_type.return_value.inspect.return_value = changed
                report = index.schema_report()

        by_file = {entry["source_file"]: entry for entry in report["files"]}
        codes = {
            name: {(issue["severity"], issue["code"]) for issue in entry["issues"]}
            for name, entry in by_file.items()
        }
        self.assertEqual(
            codes["Pending.md"],
            {("warning", "pending_overdue"), ("info", "changed_evidence_anchors")},
        )
        self.assertEqual(
            codes["Rule.md"],
            {("warning", "stale_verification"), ("info", "changed_evidence_anchors")},
        )
        self.assertEqual(codes["Reference.md"], {("info", "changed_evidence_anchors")})
        self.assertEqual(report["summary"]["files_with_issues"], 2)
        self.assertEqual(report["summary"]["files_with_errors"], 0)
        self.assertEqual(report["summary"]["by_severity"], {"error": 0, "warning": 2, "info": 3})

    def test_schema_report_warns_for_notes_over_line_limit(self) -> None:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            oversized_body = "\n".join(
                [
                    "# Oversized",
                    "",
                    "## Summary",
                    "This note is intentionally too long.",
                    "",
                    "## Key facts",
                    "- One fact.",
                    "",
                    "## Evidence",
                    "- README.md",
                    "",
                    "## Retrieval hints",
                    "- oversized note",
                    *["extra detail" for _ in range(8)],
                ]
            )
            (wiki_root / "Oversized.md").write_text(oversized_body, encoding="utf-8")
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
                note_max_lines=20,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            report = index.schema_report()

        self.assertEqual(report["summary"]["max_note_lines"], 20)
        self.assertEqual(report["summary"]["oversized_files"], 1)
        entry = report["files"][0]
        self.assertGreater(entry["line_count"], 20)
        issue_codes = {issue["code"] for issue in entry["issues"]}
        self.assertIn("note_too_large", issue_codes)

    def test_schema_report_bounds_large_missing_evidence_inventory_warnings(self) -> None:
        with TemporaryDirectory() as tmpdir:
            wiki_root = Path(tmpdir) / "wiki"
            wiki_root.mkdir()
            anchors = "\n".join(f"- path: missing/file-{index}.cs" for index in range(6))
            (wiki_root / "Evidence.md").write_text(
                f"""# Evidence

## Summary
Evidence warning fixture.

## Key facts
- One fact.

## Evidence
{anchors}

## Retrieval hints
- bounded evidence warnings
""",
                encoding="utf-8",
            )
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=Path(tmpdir) / "kb",
                embedding_model="dummy",
                staleness_days=90,
                evidence_max_anchors=2,
            )
            audited = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(audited.close)
            report = audited.schema_report()

        evidence_issues = [
            issue for issue in report["files"][0]["issues"] if "evidence" in issue["code"]
        ]
        self.assertEqual(
            [issue["code"] for issue in evidence_issues],
            ["missing_evidence_anchors", "evidence_inventory_too_large"],
        )
        self.assertIn("(+2 more)", evidence_issues[0]["message"])


class RankingTests(unittest.TestCase):
    def setUp(self) -> None:
        install_fakes()
        sys.modules.pop("kb_service.indexer", None)
        self.indexer_module = importlib.import_module("kb_service.indexer")

    def candidate(
        self,
        source: str,
        score: float,
        record_type: str,
        *,
        verification_required: bool = False,
        status: str = "active",
        chunk_idx: int = 0,
        evidence_state: str = "present",
    ):
        packet = None
        if record_type == "packet":
            packet = {
                "source": source,
                "rule": f"Owner contract for {source}",
                "verification_required": verification_required,
                "status": status,
                "evidence_state": evidence_state,
            }
        return self.indexer_module.SearchCandidate(
            source_file=source,
            chunk_idx=chunk_idx,
            semantic_score=score,
            context=f"Context for {source}",
            record_type=record_type,
            packet=packet,
            metadata={"note_status": status},
        )

    def test_strong_chunk_outranks_weak_packet(self) -> None:
        weak_packet = self.candidate("weak.md", 0.30, "packet")
        strong_chunk = self.candidate("strong.md", 0.70, "chunk")

        ranked = self.indexer_module.KnowledgeIndex._select_ranked_candidates(
            [weak_packet, strong_chunk], 2
        )

        self.assertIs(ranked[0], strong_chunk)

    def test_small_boost_prefers_relevant_verified_owner_packet(self) -> None:
        owner_packet = self.candidate("owner.md", 0.70, "packet")
        owner_chunk = self.candidate("owner.md", 0.72, "chunk", chunk_idx=1)
        other_chunk = self.candidate("other.md", 0.50, "chunk")

        ranked = self.indexer_module.KnowledgeIndex._select_ranked_candidates(
            [owner_chunk, owner_packet, other_chunk], 3
        )

        self.assertIs(ranked[0], owner_packet)
        self.assertGreater(owner_packet.ranking_score, owner_chunk.ranking_score)

    def test_unverified_packet_is_penalized(self) -> None:
        packet = self.candidate("owner.md", 0.70, "packet", verification_required=True)
        chunk = self.candidate("owner.md", 0.72, "chunk", chunk_idx=1)

        ranked = self.indexer_module.KnowledgeIndex._select_ranked_candidates(
            [packet, chunk], 2
        )

        self.assertIs(ranked[0], chunk)

    def test_changed_evidence_packet_is_auto_demoted(self) -> None:
        # Same relevance for two owner packets; the one whose evidence changed
        # since verification must be demoted so drift self-corrects.
        fresh = self.candidate("fresh.md", 0.70, "packet")
        drifted = self.candidate(
            "drifted.md",
            0.70,
            "packet",
            verification_required=True,
            evidence_state="changed_since_verification",
        )

        self.assertGreater(fresh.ranking_score, drifted.ranking_score)
        ranked = self.indexer_module.KnowledgeIndex._select_ranked_candidates(
            [drifted, fresh], 2
        )
        self.assertIs(ranked[0], fresh)

    def test_missing_evidence_incurs_extra_penalty_over_unverified(self) -> None:
        unverified = self.candidate("a.md", 0.70, "packet", verification_required=True)
        missing = self.candidate(
            "b.md",
            0.70,
            "packet",
            verification_required=True,
            evidence_state="missing",
        )
        self.assertGreater(unverified.ranking_score, missing.ranking_score)

    def test_source_diversity_prevents_one_note_filling_results(self) -> None:
        candidates = [
            self.candidate("owner.md", 0.90, "packet"),
            self.candidate("owner.md", 0.85, "chunk", chunk_idx=1),
            self.candidate("owner.md", 0.80, "chunk", chunk_idx=2),
            self.candidate("support.md", 0.60, "packet"),
        ]

        ranked = self.indexer_module.KnowledgeIndex._select_ranked_candidates(candidates, 4)

        self.assertEqual([item.source_file for item in ranked[:2]], ["owner.md", "support.md"])
        self.assertLessEqual(sum(item.source_file == "owner.md" for item in ranked), 2)

    def test_inactive_notes_require_explicit_history_option(self) -> None:
        active = self.candidate("active.md", 0.50, "packet")
        deprecated = self.candidate("old.md", 0.95, "packet", status="deprecated")

        default = self.indexer_module.KnowledgeIndex._select_ranked_candidates(
            [deprecated, active], 2
        )
        history = self.indexer_module.KnowledgeIndex._select_ranked_candidates(
            [deprecated, active], 2, include_inactive=True
        )

        self.assertEqual([item.source_file for item in default], ["active.md"])
        self.assertEqual(history[0].source_file, "old.md")

    def test_minimum_relevance_filters_unrelated_candidates(self) -> None:
        unrelated = self.candidate("unrelated.md", 0.30, "chunk")
        relevant = self.candidate("owner.md", 0.50, "packet")

        miss = self.indexer_module.KnowledgeIndex._select_ranked_candidates(
            [unrelated], 3, min_relevance=0.35
        )
        hit = self.indexer_module.KnowledgeIndex._select_ranked_candidates(
            [unrelated, relevant], 3, min_relevance=0.35
        )

        self.assertEqual(miss, [])
        self.assertEqual([item.source_file for item in hit], ["owner.md"])


class WikiPathSafetyTests(unittest.TestCase):
    def setUp(self) -> None:
        install_fakes()
        sys.modules.pop("kb_service.indexer", None)
        self.indexer_module = importlib.import_module("kb_service.indexer")

    def make_index(self, root: Path):
        wiki_root = root / "wiki"
        wiki_root.mkdir()
        settings = types.SimpleNamespace(
            wiki_root=wiki_root,
            kb_root=root / "kb",
            embedding_model="dummy",
            staleness_days=90,
        )
        index = self.indexer_module.KnowledgeIndex(settings)
        self.addCleanup(index.close)
        return index, wiki_root

    def assert_rejected_for_read_and_write(self, index, path: str) -> None:
        with self.assertRaises(ValueError, msg=f"read accepted unsafe path: {path}"):
            index.read_doc(path)
        with self.assertRaises(ValueError, msg=f"write accepted unsafe path: {path}"):
            index.write_doc(path, "unsafe")

    def test_valid_nested_markdown_read_and_write(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, wiki_root = self.make_index(Path(tmpdir))
            created = index.write_doc("components/test.md", "# Safe\n")

            self.assertEqual(created["status"], "ok")
            read = index.read_doc("components\\test.md")
            self.assertEqual(read["content"], "# Safe\n")
            self.assertEqual((wiki_root / "components" / "test.md").read_text(encoding="utf-8"), "# Safe\n")

    def test_edit_preserves_surrounding_bytes_and_supports_deletion(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, wiki_root = self.make_index(Path(tmpdir))
            original = "---\r\ntitle: Café\r\n---\r\n# Heading\r\nold body\r\nend"
            index.write_doc("owner.md", original)
            self.assertEqual(index.read_doc("owner.md")["content"], original)
            result = index.edit_doc("owner.md", "old body", "new body\r\nextra")
            self.assertEqual(result, {"status": "ok", "path": "owner.md"})
            expected = original.replace("old body", "new body\r\nextra")
            self.assertEqual((wiki_root / "owner.md").read_bytes(), expected.encode("utf-8"))
            index.edit_doc("owner.md", "new body\r\nextra", "")
            self.assertEqual(index.read_doc("owner.md")["content"], original.replace("old body", ""))

    def test_edit_tolerates_line_ending_differences_and_keeps_note_style(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, wiki_root = self.make_index(Path(tmpdir))
            index.write_doc("crlf.md", "# Title\r\n\r\nfirst line\r\nsecond line\r\n")
            result = index.edit_doc("crlf.md", "first line\nsecond line", "one\ntwo")
            self.assertEqual(result["status"], "ok")
            self.assertEqual((wiki_root / "crlf.md").read_bytes(), b"# Title\r\n\r\none\r\ntwo\r\n")

            index.write_doc("lf.md", "# Title\n\nfirst line\nsecond line\n")
            result = index.edit_doc("lf.md", "first line\r\nsecond line", "one\r\ntwo")
            self.assertEqual(result["status"], "ok")
            self.assertEqual((wiki_root / "lf.md").read_bytes(), b"# Title\n\none\ntwo\n")

            self.assertEqual(index.edit_doc("lf.md", "one\r\nmissing", "x")["reason"], "text_not_found")

    def test_edit_conflicts_and_invalid_arguments_do_not_write(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, wiki_root = self.make_index(Path(tmpdir))
            index.write_doc("owner.md", "aaa repeated repeated")
            for old, reason in (("missing", "text_not_found"), ("repeated", "ambiguous_match"), ("aa", "ambiguous_match")):
                result = index.edit_doc("owner.md", old, "replacement")
                self.assertEqual(result["reason"], reason)
            for old, new in (("", "x"), (None, "x"), ("aaa", None)):
                with self.assertRaises(ValueError):
                    index.edit_doc("owner.md", old, new)
            self.assertEqual(index.read_doc("owner.md")["content"], "aaa repeated repeated")
            self.assertEqual(index.edit_doc("absent.md", "x", "y")["reason"], "not_found")
            self.assertFalse((wiki_root / "absent.md").exists())
            with self.assertRaises(ValueError):
                index.edit_doc("../outside.md", "x", "y")

    NOTE = "---\ntitle: T\nkind: component\nlast_verified: 2020-01-01\n---\n# T\n\nBody.\n"

    def make_git_index(self, root: Path):
        for args in (("init",), ("config", "user.email", "v@example.test"), ("config", "user.name", "V")):
            subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)
        index, wiki_root = self.make_index(root)
        (root / "src.txt").write_text("code\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(root), "add", "."], check=True, capture_output=True)
        subprocess.run(["git", "-C", str(root), "commit", "-m", "init"], check=True, capture_output=True)
        head = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "HEAD"], check=True, capture_output=True, text=True
        ).stdout.strip()
        return index, wiki_root, head

    def _frontmatter(self):
        return patch.object(self.indexer_module.frontmatter, "loads", side_effect=_yaml_frontmatter)

    def test_verify_confirmed_writes_block_and_last_verified(self) -> None:
        with TemporaryDirectory() as tmpdir, self._frontmatter():
            index, wiki_root, head = self.make_git_index(Path(tmpdir))
            index.write_doc("n.md", self.NOTE)
            result = index.verify_doc("n.md", "confirmed", "  routes checked  ")
            today = date.today().isoformat()
            expected = {"commit": head, "date": today, "by": "agent", "result": "confirmed", "scope": "routes checked"}
            self.assertEqual(result, {"status": "ok", "path": "n.md", "verification": expected})
            text = (wiki_root / "n.md").read_text(encoding="utf-8")
            meta = _yaml_frontmatter(text).metadata
            self.assertEqual(meta["verification"], expected)
            self.assertEqual(str(meta["last_verified"]), today)
            self.assertTrue(text.endswith("# T\n\nBody.\n"))

    def test_verify_uncertain_keeps_last_verified(self) -> None:
        with TemporaryDirectory() as tmpdir, self._frontmatter():
            index, wiki_root, _ = self.make_git_index(Path(tmpdir))
            index.write_doc("n.md", self.NOTE)
            index.verify_doc("n.md", "uncertain", "could not tell")
            meta = _yaml_frontmatter((wiki_root / "n.md").read_text(encoding="utf-8")).metadata
            self.assertEqual(str(meta["last_verified"]), "2020-01-01")
            self.assertEqual(meta["verification"]["result"], "uncertain")

    def test_verify_replaces_human_block(self) -> None:
        with TemporaryDirectory() as tmpdir, self._frontmatter():
            index, wiki_root, head = self.make_git_index(Path(tmpdir))
            human = "---\ntitle: T\nverification:\n  commit: abc\n  date: 2020-01-01\n  by: human\n  result: confirmed\n  scope: old\n---\nBody\n"
            index.write_doc("n.md", human)
            index.verify_doc("n.md", "confirmed", "new scope")
            meta = _yaml_frontmatter((wiki_root / "n.md").read_text(encoding="utf-8")).metadata
            self.assertEqual(meta["verification"]["by"], "agent")
            self.assertEqual(meta["verification"]["commit"], head)
            self.assertEqual(meta["verification"]["scope"], "new scope")

    def test_verify_conflicts(self) -> None:
        with TemporaryDirectory() as tmpdir, self._frontmatter():
            index, wiki_root, _ = self.make_git_index(Path(tmpdir))
            index.write_doc("plain.md", "# No frontmatter\n")
            index.write_doc("pend.md", "---\ntitle: P\nstatus: Pending\n---\nBody\n")
            before = {name: (wiki_root / name).read_bytes() for name in ("plain.md", "pend.md")}
            self.assertEqual(index.verify_doc("gone.md", "confirmed", "x")["reason"], "not_found")
            self.assertEqual(index.verify_doc("plain.md", "confirmed", "x")["reason"], "no_frontmatter")
            self.assertEqual(index.verify_doc("pend.md", "confirmed", "x"), {"status": "conflict", "reason": "pending_note", "path": "pend.md"})
            self.assertEqual(before, {name: (wiki_root / name).read_bytes() for name in before})
            self.assertFalse((wiki_root / "gone.md").exists())

    def test_verify_rejects_bad_input(self) -> None:
        with TemporaryDirectory() as tmpdir, self._frontmatter():
            index, wiki_root, _ = self.make_git_index(Path(tmpdir))
            index.write_doc("n.md", self.NOTE)
            for result, scope in (("maybe", "x"), ("confirmed", "  "), ("confirmed", "x" * 201)):
                with self.assertRaises(ValueError):
                    index.verify_doc("n.md", result, scope)
            self.assertEqual((wiki_root / "n.md").read_text(encoding="utf-8"), self.NOTE)

    def test_verify_outside_git_omits_commit(self) -> None:
        with TemporaryDirectory() as tmpdir, self._frontmatter():
            index, wiki_root = self.make_index(Path(tmpdir))
            index.write_doc("n.md", self.NOTE)
            with patch("kb_service.evidence.subprocess.run", side_effect=FileNotFoundError):
                result = index.verify_doc("n.md", "confirmed", "x")
            self.assertEqual(result["status"], "ok")
            self.assertNotIn("commit", result["verification"])
            meta = _yaml_frontmatter((wiki_root / "n.md").read_text(encoding="utf-8")).metadata
            self.assertNotIn("commit", meta["verification"])

    def test_queue_cache_rebuilds_on_a_new_day(self) -> None:
        with TemporaryDirectory() as tmpdir, self._frontmatter():
            root = Path(tmpdir)
            index, _, _ = self.make_git_index(root)
            index.settings.chunk_tokens = 32
            index.write_doc("n.md", "---\ntitle: T\n---\n# T\n\n## Summary\n\nS.\n")
            index.reindex()
            first = index.verification_queue()
            self.assertIs(index.verification_queue(), first)
            real = self.indexer_module.date

            class Tomorrow(real):
                @classmethod
                def today(cls):
                    return real.today() + timedelta(days=1)

            with patch.object(self.indexer_module, "date", Tomorrow):
                self.assertIsNot(index.verification_queue(), first)

    def test_concurrent_edits_cannot_both_replace_stale_text(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, _ = self.make_index(Path(tmpdir))
            index.write_doc("owner.md", "original")
            barrier = Barrier(2)
            def edit(replacement):
                barrier.wait()
                return index.edit_doc("owner.md", "original", replacement)
            with ThreadPoolExecutor(max_workers=2) as executor:
                results = list(executor.map(edit, ["first", "second"]))
            self.assertEqual(sorted(result["status"] for result in results), ["conflict", "ok"])
            self.assertIn(index.read_doc("owner.md")["content"], {"first", "second"})

    def test_interrupted_edit_leaves_original_and_no_temporary_file(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, wiki_root = self.make_index(Path(tmpdir))
            index.write_doc("owner.md", "original")
            with patch("kb_service.atomic_io.os.replace", side_effect=OSError("interrupted")):
                with self.assertRaises(OSError):
                    index.edit_doc("owner.md", "original", "replacement")
            self.assertEqual(index.read_doc("owner.md")["content"], "original")
            self.assertEqual(list(wiki_root.glob(".owner.md.*.tmp")), [])

    def test_concurrent_uncoordinated_writers_remain_atomic(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, _ = self.make_index(Path(tmpdir))
            index.write_doc("owner.md", "version one")
            barrier = Barrier(2)

            def write(content: str):
                barrier.wait()
                return index.write_doc("owner.md", content)

            with ThreadPoolExecutor(max_workers=2) as executor:
                results = list(executor.map(write, ["version two-a", "version two-b"]))

            self.assertEqual(sorted(result["status"] for result in results), ["ok", "ok"])
            final = index.read_doc("owner.md")
            self.assertIn(final["content"], {"version two-a", "version two-b"})

    def test_replacing_existing_note_is_allowed_without_hash(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, _ = self.make_index(Path(tmpdir))
            created = index.write_doc("owner.md", "original")

            replacement = index.write_doc("owner.md", "unsafe replacement")

            self.assertEqual(replacement["status"], "ok")
            self.assertEqual(index.read_doc("owner.md")["content"], "unsafe replacement")

    def test_interrupted_note_replace_leaves_original_and_no_temporary_file(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, wiki_root = self.make_index(Path(tmpdir))
            created = index.write_doc("owner.md", "original")

            with patch("kb_service.atomic_io.os.replace", side_effect=OSError("simulated interruption")):
                with self.assertRaises(OSError):
                    index.write_doc("owner.md", "partial replacement")

            self.assertEqual(index.read_doc("owner.md")["content"], "original")
            self.assertEqual(list(wiki_root.glob(".owner.md.*.tmp")), [])

    def test_failed_manifest_write_leaves_valid_original(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, _ = self.make_index(Path(tmpdir))
            index._write_manifest({"files": {"first.md": {"hash": "one"}}})
            original = index._read_manifest()

            with self.assertRaises(Exception):
                index._write_manifest(
                    {"files": {"second.md": {"hash": "two"}}},
                    {"second.md": [("second.md::chunk::0", object(), "")]},
                )

            self.assertEqual(index._read_manifest(), original)
            self.assertFalse((index.settings.kb_root / "manifest.json").exists())

    def test_index_revision_ignores_manifest_timestamp_churn(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, _ = self.make_index(Path(tmpdir))
            files = {"owner.md": {"hash": "stable"}}
            index._write_manifest({"files": files})
            first = index.index_revision()
            index._write_manifest({"files": files})

            self.assertEqual(index.index_revision(), first)

    def test_reindex_writes_keyword_rows_incrementally(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=root / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
                top_k=3,
                max_top_k=5,
                min_relevance=0.35,
                merge_adjacent_window=0,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            index.write_doc("alpha.md", "# Alpha\n\nAlpha unique_alpha details.\n")
            index.write_doc("beta.md", "# Beta\n\nBeta unique_beta details.\n")
            index.reindex()

            def rows_by_source() -> dict[str, list[tuple[int, str]]]:
                with index.store.snapshot() as conn:
                    return {
                        source: conn.execute(
                            "SELECT rowid, terms FROM lexical WHERE source_file = ? ORDER BY rowid",
                            (source,),
                        ).fetchall()
                        for source in ("alpha.md", "beta.md")
                    }

            before = rows_by_source()
            self.assertTrue(before["alpha.md"] and before["beta.md"])
            self.assertTrue(
                any(record_id.startswith("beta.md::") for record_id in
                    [r[0] for r in index.store._conn().execute("SELECT record_id FROM lexical").fetchall()])
            )

            (wiki_root / "beta.md").write_text("# Beta\n\nBeta changed unique_gamma.\n", encoding="utf-8")
            with patch.object(index.collection, "get", wraps=index.collection.get) as get_calls:
                index.reindex()
                index.search("unique_gamma")
                self.assertFalse(
                    [call for call in get_calls.call_args_list if not call.kwargs.get("ids")]
                )

            after = rows_by_source()
            self.assertEqual(after["alpha.md"], before["alpha.md"])
            self.assertNotEqual(after["beta.md"], before["beta.md"])
            self.assertIn("unique_gamma", after["beta.md"][0][1] + " ".join(t for _, t in after["beta.md"]))

            index.delete_doc("beta.md")
            index.reindex()
            self.assertEqual(rows_by_source()["beta.md"], [])

    def test_rejects_traversal_prefix_sibling_and_absolute_paths(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            index, _ = self.make_index(root)
            paths = [
                "../outside.md",
                "..\\outside.md",
                "../wiki-other/file.md",
                str((root / "absolute.md").resolve()),
                "C:\\outside\\file.md",
                "\\\\server\\share\\file.md",
            ]
            for path in paths:
                with self.subTest(path=path):
                    self.assert_rejected_for_read_and_write(index, path)

    def test_rejects_hidden_and_non_markdown_paths(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, _ = self.make_index(Path(tmpdir))
            for path in [".obsidian/config.md", "nested/.private.md", "notes.txt", "notes.MD"]:
                with self.subTest(path=path):
                    self.assert_rejected_for_read_and_write(index, path)

    def test_rejects_symlink_escape(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            index, wiki_root = self.make_index(root)
            outside = root / "outside"
            outside.mkdir()
            (outside / "secret.md").write_text("secret", encoding="utf-8")
            link = wiki_root / "linked"
            try:
                os.symlink(outside, link, target_is_directory=True)
            except OSError as error:
                self.fail(f"test environment could not create the required symlink: {error}")

            self.assert_rejected_for_read_and_write(index, "linked/secret.md")

    def test_rename_rejects_inbound_links_then_succeeds_after_link_update(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index, _ = self.make_index(Path(tmpdir))
            source = index.write_doc("owner.md", "# Owner\n")
            referring = index.write_doc("map.md", "See [[owner#Contract|the owner contract]].\n")

            conflict = index.rename_doc("owner.md", "archive/owner.md")
            self.assertEqual(conflict["reason"], "inbound_links_exist")
            self.assertEqual(conflict["inbound_links"], ["map.md"])

            updated_map = index.write_doc("map.md", "No inbound link.\n")
            self.assertEqual(updated_map["status"], "ok")
            renamed = index.rename_doc("owner.md", "archive/owner.md")
            self.assertEqual(renamed["status"], "ok")
            self.assertEqual(index.read_doc("archive/owner.md")["content"], "# Owner\n")
            with self.assertRaises(FileNotFoundError):
                index.read_doc("owner.md")

    def test_delete_removes_index_records_on_reindex(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            settings = types.SimpleNamespace(
                wiki_root=wiki_root,
                kb_root=root / "kb",
                embedding_model="dummy",
                staleness_days=90,
                chunk_tokens=32,
            )
            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            created = index.write_doc("owner.md", "# Owner\n\nOwner details.\n")
            index.reindex()

            deleted = index.delete_doc("owner.md")
            result = index.reindex()

            self.assertEqual(deleted["status"], "ok")
            self.assertEqual(result["removed"], 1)
            self.assertEqual(index.list_docs(), [])
            self.assertTrue(index.collection.delete_calls)


class MemoryCollection:
    """Keeps Chroma's rules: ``add`` skips ids it has, ``update`` merges metadata."""

    def __init__(self):
        self.records = {}

    def add(self, ids, embeddings=None, documents=None, metadatas=None):
        for position, record_id in enumerate(ids):
            self.records.setdefault(record_id, (documents[position], metadatas[position]))

    def update(self, ids, metadatas):
        for record_id, metadata in zip(ids, metadatas):
            if record_id in self.records:
                document, old = self.records[record_id]
                self.records[record_id] = (document, {**old, **metadata})

    def delete(self, ids=None, where=None):
        sources = where["source_file"]["$in"] if where else ()
        for record_id, (_, metadata) in list(self.records.items()):
            if record_id in (ids or ()) or metadata["source_file"] in sources:
                del self.records[record_id]

    def get(self, ids=None, include=None):
        found = [i for i in (self.records if ids is None else ids) if i in self.records]
        return {
            "ids": found,
            "documents": [self.records[i][0] for i in found],
            "metadatas": [self.records[i][1] for i in found],
        }

    def query(self, query_embeddings=None, n_results=None, include=None, where=None):
        got = self.get()
        return {**{key: [value] for key, value in got.items()}, "distances": [[0.2] * len(got["ids"])]}

    def count(self):
        return len(self.records)


class MemoryClient:
    """Stateful Chroma stand-in that persists collections across KnowledgeIndex instances."""

    def __init__(self):
        self.collections = {}

    def get_or_create_collection(self, name, **kwargs):
        return self.collections.setdefault(name, MemoryCollection())

    def list_collections(self):
        return list(self.collections)

    def delete_collection(self, name):
        del self.collections[name]


class StoreUpgradeTests(unittest.TestCase):
    def setUp(self) -> None:
        install_fakes()
        sys.modules.pop("kb_service.indexer", None)
        self.indexer_module = importlib.import_module("kb_service.indexer")
        self.client = MemoryClient()
        patcher = patch.object(
            self.indexer_module.chromadb, "PersistentClient", lambda path: self.client
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def make_settings(self, root: Path):
        wiki_root = root / "wiki"
        wiki_root.mkdir(exist_ok=True)
        return types.SimpleNamespace(
            wiki_root=wiki_root,
            kb_root=root / "kb",
            embedding_model="dummy",
            staleness_days=90,
            chunk_tokens=32,
        )

    def test_upgrade_from_json_manifest_rebuilds_cleanly(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            settings = self.make_settings(root)
            (settings.wiki_root / "current.md").write_text("# Current\n\nBody.\n", encoding="utf-8")
            settings.kb_root.mkdir()
            (settings.kb_root / "manifest.json").write_text(
                '{"files": {"gone.md": {"chunk_ids": ["gone-1"]}}}', encoding="utf-8"
            )
            self.client.get_or_create_collection("wiki_chunks").add(
                ids=["gone-1"], documents=["orphan"], metadatas=[{"source_file": "gone.md"}]
            )

            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)
            index.reindex()

            self.assertFalse((settings.kb_root / "manifest.json").exists())
            self.assertEqual(index.store.store_version(), STORE_VERSION)
            collection = self.client.collections["wiki_chunks"]
            self.assertNotIn("gone-1", collection.records)
            self.assertTrue(collection.records)
            self.assertEqual(
                {meta["source_file"] for _, meta in collection.records.values()},
                {"current.md"},
            )
            index.close()

    def test_store_version_mismatch_resets(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = self.make_settings(Path(tmpdir))
            first = self.indexer_module.KnowledgeIndex(settings)
            first.store.write_manifest({"files": {"old.md": {"chunk_ids": ["old-1"]}}})
            first.store._conn().execute("UPDATE meta SET value='0' WHERE key='store_version'")
            self.client.get_or_create_collection("wiki_chunks").add(
                ids=["old-1"], documents=["stale"], metadatas=[{"source_file": "old.md"}]
            )
            first.close()

            second = self.indexer_module.KnowledgeIndex(settings)

            self.assertEqual(second.store.store_version(), STORE_VERSION)
            self.assertEqual(second._read_manifest()["files"], {})
            self.assertEqual(self.client.collections["wiki_chunks"].count(), 0)
            second.close()

    def test_failed_collection_drop_aborts_upgrade_without_reset(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = self.make_settings(Path(tmpdir))
            settings.kb_root.mkdir()
            (settings.kb_root / "manifest.json").write_text('{"files": {}}', encoding="utf-8")
            self.client.get_or_create_collection("wiki_chunks")
            self.client.delete_collection = Mock(side_effect=RuntimeError("disk I/O error"))

            with self.assertRaisesRegex(RuntimeError, "disk I/O error"):
                self.indexer_module.KnowledgeIndex(settings)

            self.assertTrue((settings.kb_root / "manifest.json").exists())
            probe = IndexStore(settings.kb_root / "index.db")
            try:
                self.assertIsNone(probe.store_version())
            finally:
                probe.close()

    def test_damaged_index_db_is_quarantined_and_rebuilt(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = self.make_settings(Path(tmpdir))
            settings.kb_root.mkdir()
            (settings.kb_root / "index.db").write_bytes(b"this is not a sqlite database" * 100)
            self.client.get_or_create_collection("wiki_chunks").add(
                ids=["old-1"], documents=["stale"], metadatas=[{"source_file": "old.md"}]
            )

            index = self.indexer_module.KnowledgeIndex(settings)
            self.addCleanup(index.close)

            self.assertEqual(index.store.store_version(), STORE_VERSION)
            self.assertEqual(index._read_manifest()["files"], {})
            self.assertEqual(self.client.collections["wiki_chunks"].count(), 0)
            names = sorted(p.name for p in settings.kb_root.iterdir())
            self.assertTrue(any(n.startswith("index.db.corrupt-") for n in names), names)
            index.close()

    def test_locked_index_db_is_not_quarantined(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = self.make_settings(Path(tmpdir))
            settings.kb_root.mkdir()
            db = settings.kb_root / "index.db"
            self.client.get_or_create_collection("wiki_chunks").add(
                ids=["keep-1"], documents=["kept"], metadatas=[{"source_file": "keep.md"}]
            )
            locked = sqlite3.OperationalError("database is locked")
            locked.sqlite_errorcode = sqlite3.SQLITE_BUSY

            with patch.object(IndexStore, "store_version", side_effect=locked):
                with self.assertRaisesRegex(sqlite3.OperationalError, "database is locked"):
                    self.indexer_module.KnowledgeIndex(settings)

            self.assertEqual(self.client.collections["wiki_chunks"].count(), 1)
            self.assertFalse(any(".corrupt-" in p.name for p in settings.kb_root.iterdir()))

    def test_matching_store_version_keeps_existing_index(self) -> None:
        with TemporaryDirectory() as tmpdir:
            settings = self.make_settings(Path(tmpdir))
            first = self.indexer_module.KnowledgeIndex(settings)
            first.store.write_manifest({"files": {"kept.md": {"chunk_ids": ["kept-1"]}}})
            self.client.get_or_create_collection("wiki_chunks").add(
                ids=["kept-1"], documents=["kept"], metadatas=[{"source_file": "kept.md"}]
            )
            first.close()

            second = self.indexer_module.KnowledgeIndex(settings)

            self.assertIn("kept.md", second._read_manifest()["files"])
            self.assertEqual(self.client.collections["wiki_chunks"].count(), 1)
            second.close()

    def test_close_is_idempotent(self) -> None:
        with TemporaryDirectory() as tmpdir:
            index = self.indexer_module.KnowledgeIndex(self.make_settings(Path(tmpdir)))
            index.close()
            index.close()


try:
    import chromadb as _real_chromadb  # noqa: F401  (may be shadowed by fakes; checked below)
    _REAL_CHROMA = hasattr(_real_chromadb, "__file__")
except ImportError:
    _REAL_CHROMA = False


@unittest.skipUnless(_REAL_CHROMA, "chromadb is not installed")
class RealChromaUpgradeTests(unittest.TestCase):
    def test_upgrade_drops_orphans_in_a_real_persistent_collection(self) -> None:
        install_fakes()
        sys.modules["chromadb"] = _real_chromadb  # keep the embedding fake, use real Chroma
        self.addCleanup(install_fakes)
        sys.modules.pop("kb_service.indexer", None)
        indexer_module = importlib.import_module("kb_service.indexer")
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            wiki_root = root / "wiki"
            wiki_root.mkdir()
            (wiki_root / "current.md").write_text("# Current\n\nBody.\n", encoding="utf-8")
            kb_root = root / "kb"
            kb_root.mkdir()
            (kb_root / "manifest.json").write_text('{"files": {}}', encoding="utf-8")
            seed = _real_chromadb.PersistentClient(path=str(kb_root / "chroma"))
            seeded = seed.get_or_create_collection("wiki_chunks", metadata={"hnsw:space": "cosine"})
            seeded.add(
                ids=["gone-1"], embeddings=[[0.0] * 384], documents=["orphan"],
                metadatas=[{"source_file": "gone.md"}],
            )
            del seeded, seed
            settings = types.SimpleNamespace(
                wiki_root=wiki_root, kb_root=kb_root, embedding_model="dummy",
                staleness_days=90, chunk_tokens=32,
            )
            index = indexer_module.KnowledgeIndex(settings)
            index.provider.embed = lambda texts: [[0.1] * 384 for _ in texts]
            index.reindex()
            stored = index.collection.get(include=["metadatas"])
            index.close()

            self.assertFalse((kb_root / "manifest.json").exists())
            self.assertNotIn("gone-1", stored["ids"])
            self.assertTrue(stored["ids"])
            self.assertEqual({m["source_file"] for m in stored["metadatas"]}, {"current.md"})


class VectorStoreRecoveryTests(unittest.TestCase):
    def setUp(self) -> None:
        install_fakes()
        sys.modules.pop("kb_service.indexer", None)
        self.indexer_module = importlib.import_module("kb_service.indexer")

    def make_index(self):
        index = self.indexer_module.KnowledgeIndex.__new__(self.indexer_module.KnowledgeIndex)
        index.client = Mock()
        index.client.get_or_create_collection.return_value = Mock()
        index.collection = Mock()
        index.store = Mock()
        return index

    def test_hnsw_compaction_failure_resets_derived_collection_then_retries_once(self) -> None:
        index = self.make_index()
        index._reindex_unlocked = Mock(side_effect=[
            RuntimeError("Error in compaction: Failed to apply logs to the hnsw segment writer"),
            {"changed": 12},
        ])

        result = index._reindex_with_recovery()

        self.assertEqual(result, {"changed": 12})
        index.client.delete_collection.assert_called_once_with("wiki_chunks")
        index.client.get_or_create_collection.assert_called_once_with(
            "wiki_chunks", metadata={"hnsw:space": "cosine"}
        )
        index.store.reset.assert_called_once_with()
        self.assertEqual(index._reindex_unlocked.call_count, 2)

    def test_unrelated_error_is_not_treated_as_vector_store_corruption(self) -> None:
        index = self.make_index()
        index._reindex_unlocked = Mock(side_effect=RuntimeError("network unavailable"))

        with self.assertRaisesRegex(RuntimeError, "network unavailable"):
            index._reindex_with_recovery()

        index.client.delete_collection.assert_not_called()

    def test_targeted_reindex_recovers_by_running_a_full_rebuild(self) -> None:
        index = self.make_index()
        index._reindex_paths_unlocked = Mock(side_effect=RuntimeError(
            "Failed to apply logs to the hnsw segment writer"
        ))
        index._reindex_unlocked = Mock(return_value={"changed": 12})

        result = index.reindex_paths({"changed.md"})

        self.assertEqual(result, {"changed": 12})
        index.client.delete_collection.assert_called_once_with("wiki_chunks")
        index._reindex_unlocked.assert_called_once()


class VerificationStateTests(unittest.TestCase):
    def setUp(self) -> None:
        install_fakes()
        sys.modules.pop("kb_service.indexer", None)
        self.indexer_module = importlib.import_module("kb_service.indexer")
        patcher = patch.object(self.indexer_module.frontmatter, "loads", side_effect=_yaml_frontmatter)
        patcher.start()
        self.addCleanup(patcher.stop)

    @staticmethod
    def git(root: Path, *args: str) -> str:
        done = subprocess.run(
            ["git", "-C", str(root), *args], check=True, capture_output=True, text=True
        )
        return done.stdout.strip()

    def commit_all(self, root: Path, message: str) -> str:
        self.git(root, "add", ".")
        self.git(root, "commit", "-m", message)
        return self.git(root, "rev-parse", "HEAD")

    def make_repo(self, root: Path) -> str:
        self.git(root, "init")
        self.git(root, "config", "user.email", "t@example.test")
        self.git(root, "config", "user.name", "T")
        (root / "src").mkdir()
        (root / "wiki").mkdir()
        (root / "src" / "a.py").write_text("a = 1\n", encoding="utf-8")
        (root / "src" / "b.py").write_text("b = 1\n", encoding="utf-8")
        return self.commit_all(root, "initial")

    def note_text(self, block: str | None, evidence: str = "src/a.py") -> str:
        head = "---\nid: n\nkind: decision\nstatus: active\n"
        head += f"last_verified: {date.today().isoformat()}\n"
        if block is not None:
            head += block
        return head + (
            "---\n\n## Use this when\nChoosing.\n\n## Decision\nUse it.\n\n"
            "## Rationale\nIt works.\n\n## Consequences\nNone.\n\n"
            f"## Evidence\n- {evidence}\n\n## Retrieval hints\n- choose\n"
        )

    @staticmethod
    def block(commit: str | None, result: str = "confirmed", by: str = "agent") -> str:
        lines = ["verification:"]
        if commit is not None:
            lines.append(f"  commit: {commit}")
        lines += [f"  date: {date.today().isoformat()}", f"  by: {by}", f"  result: {result}", "  scope: checked"]
        return "\n".join(lines) + "\n"

    def make_index(self, root: Path):
        settings = types.SimpleNamespace(
            wiki_root=root / "wiki",
            repository_root=root,
            kb_root=root / "kb",
            embedding_model="dummy",
            staleness_days=90,
            chunk_tokens=32,
        )
        index = self.indexer_module.KnowledgeIndex(settings)
        self.addCleanup(index.close)
        return index

    @staticmethod
    def write_note(root: Path, text: str, name: str = "n.md") -> None:
        (root / "wiki" / name).write_bytes(text.encode("utf-8"))

    @staticmethod
    def state(index, rel: str = "n.md") -> dict:
        return index._read_manifest()["files"][rel]["verification_state"]

    @staticmethod
    def packet(index, rel: str = "n.md") -> dict:
        found = None
        for call in [*index.collection.add_calls, *index.collection.update_calls]:
            for meta in call["metadatas"]:
                if meta.get("record_type") == "packet" and meta["source_file"] == rel:
                    found = json.loads(meta["context_packet"])
        assert found is not None
        return found

    def verified_repo(self, root: Path, block_result: str = "confirmed"):
        base = self.make_repo(root)
        self.write_note(root, self.note_text(self.block(base, block_result)))
        self.commit_all(root, "note")
        index = self.make_index(root)
        index.reindex()
        return base, index

    def test_block_at_head_has_no_reasons(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base, index = self.verified_repo(root)
            state = self.state(index)
            self.assertEqual(state["baseline"], "ok")
            self.assertEqual(state["reasons"], [])
            self.assertEqual(state["commit"], base)
            self.assertTrue(state["has_block"])
            self.assertEqual(self.packet(index)["verification_reasons"], [])
            self.assertFalse(self.packet(index)["verification_required"], self.packet(index)["gaps"])

    def test_committed_anchor_change_sets_evidence_changed(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _, index = self.verified_repo(root)
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            self.commit_all(root, "change a")
            index.reindex()
            packet = self.packet(index)
            self.assertIs(packet["verification_required"], True)
            self.assertEqual(packet["verification_reasons"], ["evidence_changed"])
            self.assertEqual(self.state(index)["changed_anchors"], ["src/a.py"])

    def test_verify_then_reindex_clears_queue(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _, index = self.verified_repo(root)
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            self.commit_all(root, "change a")
            index.reindex()
            self.assertEqual(index.verification_queue()["queue"][0]["reasons"], ["evidence_changed"])
            result = index.verify_doc("n.md", "confirmed", "re-checked a.py")
            self.assertEqual(result["status"], "ok")
            self.commit_all(root, "verify")
            index.reindex()
            self.assertEqual(index.verification_queue()["queue"], [])

    def test_evidence_changed_survives_reindex_and_restart(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _, index = self.verified_repo(root)
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            self.commit_all(root, "change a")
            index.reindex()
            self.assertEqual(index.reindex()["changed"], 0)
            self.assertEqual(index.reindex()["changed"], 0)
            self.assertEqual(self.state(index)["reasons"], ["evidence_changed"])
            restarted = self.make_index(root)
            restarted.reindex()
            self.assertEqual(self.state(restarted)["reasons"], ["evidence_changed"])
            self.assertEqual(self.state(restarted)["changed_anchors"], ["src/a.py"])
            restarted.close()

    def test_uncertain_result_queues(self) -> None:
        with TemporaryDirectory() as tmpdir:
            _, index = self.verified_repo(Path(tmpdir), "uncertain")
            self.assertEqual(self.state(index)["reasons"], ["uncertain"])
            self.assertTrue(self.packet(index)["verification_required"])

    def test_unknown_commit_is_baseline_unavailable(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            self.make_repo(root)
            self.write_note(root, self.note_text(self.block("deadbeef")))
            index = self.make_index(root)
            index.reindex()
            state = self.state(index)
            self.assertEqual(state["baseline"], "unavailable")
            self.assertEqual(state["reasons"], ["baseline_unavailable"])
            self.assertEqual(state["changed_anchors"], [])

    def test_missing_commit_is_baseline_unavailable(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            self.make_repo(root)
            self.write_note(root, self.note_text(self.block(None)))
            index = self.make_index(root)
            index.reindex()
            self.assertEqual(self.state(index)["reasons"], ["baseline_unavailable"])

    def test_numeric_and_empty_commits_are_baseline_unavailable(self) -> None:
        for raw in ("12345e6", '""', "1234567"):
            with self.subTest(raw=raw), TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                self.make_repo(root)
                self.write_note(root, self.note_text(self.block(raw)))
                index = self.make_index(root)
                index.reindex()
                self.assertEqual(self.state(index)["reasons"], ["baseline_unavailable"])

    def test_not_a_git_checkout_is_baseline_unavailable(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "wiki").mkdir()
            self.write_note(root, self.note_text(self.block("abc1234")))
            index = self.make_index(root)
            index.reindex()
            state = self.state(index)
            self.assertEqual(state["reasons"], ["baseline_unavailable"])
            self.assertIsNone(state["head"])

    def test_uncertain_and_changed_evidence_keep_queue_order(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _, index = self.verified_repo(root, "uncertain")
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            self.commit_all(root, "change a")
            index.reindex()
            self.assertEqual(self.state(index)["reasons"], ["evidence_changed", "uncertain"])

    def test_legacy_note_change_hint_does_not_require_verification(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            self.make_repo(root)
            self.write_note(root, self.note_text(None))
            index = self.make_index(root)
            index.reindex()
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            index.reindex()
            packet = self.packet(index)
            self.assertEqual(packet["evidence_state"], "changed_since_verification")
            self.assertEqual(packet["verification_reasons"], [])
            self.assertFalse(packet["verification_required"])
            state = self.state(index)
            self.assertEqual(state["baseline"], "none")
            self.assertEqual(state["reasons"], [])
            self.assertFalse(state["has_block"])

    def test_invalid_block_reported_and_ignored(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base = self.make_repo(root)
            self.write_note(root, self.note_text(self.block(base, by="robot")))
            index = self.make_index(root)
            index.reindex()
            state = self.state(index)
            self.assertTrue(state["has_block"])
            self.assertFalse(state["valid"])
            self.assertEqual(state["baseline"], "none")
            self.assertEqual(state["reasons"], [])
            report = index.schema_report()
            entry = report["files"][0]
            self.assertIn("invalid_verification", [i["code"] for i in entry["issues"]])
            self.assertEqual(entry["verification_reasons"], [])

    def test_schema_report_agrees_with_index(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _, index = self.verified_repo(root)
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            self.commit_all(root, "change a")
            index.reindex()
            report = index.schema_report()
            entry = report["files"][0]
            self.assertEqual(entry["verification_reasons"], ["evidence_changed"])
            self.assertTrue(entry["verification_required"])
            self.assertEqual(report["verification"]["queue"][0]["reasons"], ["evidence_changed"])

    @staticmethod
    def inferred_rule_note(last_verified: str) -> str:
        # No kind frontmatter: the kind is inferred from the Rule/Do sections.
        return (
            f"---\nid: r\nstatus: active\nlast_verified: {last_verified}\n---\n\n"
            "## Use this when\nWriting code.\n\n## Rule\nAlways do it.\n\n"
            "## Do\n- it\n\n## Do not\n- skip it\n\n"
            "## Evidence\n- src/a.py\n\n## Retrieval hints\n- rule\n"
        )

    def test_schema_report_file_reasons_are_the_queue_reasons(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base = self.make_repo(root)
            # dependency_changed and stale come only from the queue builder.
            self.write_note(root, self.note_text(self.block(base)))
            self.write_note(
                root,
                self.note_text(None, evidence="src/b.py").replace(
                    "id: n\n", "id: d\nrelations:\n  - depends_on: n.md\n"
                ),
                "dep.md",
            )
            self.write_note(root, self.inferred_rule_note("2020-01-01"), "old.md")
            self.commit_all(root, "notes")
            index = self.make_index(root)
            index.reindex()
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            self.commit_all(root, "change a")
            index.reindex()
            report = index.schema_report()
            files = {entry["source_file"]: entry for entry in report["files"]}
            queue = {entry["path"]: entry["reasons"] for entry in report["verification"]["queue"]}
            self.assertEqual(queue["dep.md"], ["dependency_changed"])
            for path, entry in files.items():
                with self.subTest(path=path):
                    self.assertEqual(entry["verification_reasons"], queue.get(path, []))
                    if path in queue:
                        self.assertTrue(entry["verification_required"])

    def test_inferred_rule_kind_goes_stale_in_the_queue(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            self.make_repo(root)
            self.write_note(root, self.inferred_rule_note("2020-01-01"), "old.md")
            self.write_note(root, self.inferred_rule_note(date.today().isoformat()), "fresh.md")
            index = self.make_index(root)
            index.reindex()
            queue = {entry["path"]: entry for entry in index.verification_queue()["queue"]}
            self.assertEqual(queue["old.md"]["reasons"], ["stale"])
            self.assertEqual(queue["old.md"]["kind"], "rule")
            self.assertNotIn("fresh.md", queue)

    def test_verify_doc_reads_head_without_an_inspector(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _, index = self.verified_repo(root)
            head = self.git(root, "rev-parse", "HEAD")
            with patch.object(
                self.indexer_module, "EvidenceInspector", side_effect=AssertionError("full inspector")
            ):
                result = index.verify_doc("n.md", "confirmed", "checked")
            self.assertEqual(result["verification"]["commit"], head)

    def test_head_move_refreshes_unchanged_note(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _, index = self.verified_repo(root)
            self.assertEqual(self.state(index)["reasons"], [])
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            self.commit_all(root, "change a")
            embeds = len(index.provider.embed_calls)
            result = index.reindex()
            self.assertEqual(result["changed"], 1)
            self.assertEqual(self.state(index)["reasons"], ["evidence_changed"])
            # The text did not change, so its vectors stay and only the packet moves.
            self.assertEqual(self.packet(index)["verification_reasons"], ["evidence_changed"])
            self.assertEqual(len(index.provider.embed_calls), embeds)
            self.assertEqual(self.state(index)["changed_anchors"], ["src/a.py"])
            self.assertEqual(index.reindex()["changed"], 0)

    def test_unrelated_commit_does_not_reprocess_verified_notes(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            _, index = self.verified_repo(root)
            (root / "src" / "other.py").write_text("x = 1\n", encoding="utf-8")
            self.commit_all(root, "unrelated")
            self.assertEqual(index.reindex()["changed"], 0)

    def test_changed_anchor_list_only_refreshes_state_without_reprocessing(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base = self.make_repo(root)
            self.write_note(root, self.note_text(self.block(base), evidence="src/a.py\n- src/b.py"))
            self.commit_all(root, "note")
            index = self.make_index(root)
            index.reindex()
            (root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
            self.commit_all(root, "change a")
            self.assertEqual(index.reindex()["changed"], 1)
            self.assertEqual(self.state(index)["changed_anchors"], ["src/a.py"])
            # Editing b.py reprocesses once (snapshot changes); committing it later
            # changes only changed_anchors, which must not re-embed.
            (root / "src" / "b.py").write_text("b = 2\n", encoding="utf-8")
            index.reindex()
            self.commit_all(root, "change b")
            embeds = len(index.provider.embed_calls)
            self.assertEqual(index.reindex()["changed"], 0)
            self.assertEqual(len(index.provider.embed_calls), embeds)
            self.assertEqual(self.state(index)["changed_anchors"], ["src/a.py", "src/b.py"])

    def test_unmoved_head_keeps_fast_path(self) -> None:
        with TemporaryDirectory() as tmpdir:
            _, index = self.verified_repo(Path(tmpdir))
            self.assertEqual(index.reindex()["changed"], 0)

    def test_resolve_commit_is_memoised_per_inspector(self) -> None:
        from kb_service.evidence import EvidenceInspector

        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            base = self.make_repo(root)
            inspector = EvidenceInspector(root)
            calls = []
            real = inspector._git

            def counting(*args):
                calls.append(args)
                return real(*args)

            inspector._git = counting
            for _ in range(5):
                self.assertEqual(inspector.resolve_commit(base), base)
                self.assertIsNone(inspector.resolve_commit("deadbeef"))
            self.assertEqual(len([c for c in calls if c[0] == "rev-parse"]), 2)


NOTE = """---
id: {id}
kind: {kind}
status: active
last_verified: {verified}
---
# {id}

## Use this when
Working on {id}.

## Rule
{text}

## Do
- it

## Do not
- skip it

## Evidence
- src/a.py

## Retrieval hints
- {id}
"""


def note(note_id: str, text: str = "Original text.", kind: str = "rule", verified: str | None = None) -> str:
    return NOTE.format(id=note_id, text=text, kind=kind, verified=verified or date.today().isoformat())


class RealFrontmatterTestCase(unittest.TestCase):
    """An index with the real frontmatter parser over an in-memory Chroma."""

    def setUp(self) -> None:
        install_fakes()
        sys.modules["frontmatter"] = real_frontmatter
        sys.modules.pop("kb_service.indexer", None)
        self.indexer_module = importlib.import_module("kb_service.indexer")
        self.client = MemoryClient()
        patcher = patch.object(self.indexer_module, "chromadb", types.SimpleNamespace(
            PersistentClient=lambda path: self.client
        ))
        patcher.start()
        self.addCleanup(patcher.stop)
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.wiki = self.root / "wiki"
        self.wiki.mkdir()
        (self.root / "src").mkdir()
        (self.root / "src" / "a.py").write_text("a = 1\n", encoding="utf-8")

    def make_index(self, **overrides):
        settings = dict(
            wiki_root=self.wiki,
            repository_root=self.root,
            kb_root=self.root / "kb",
            embedding_model="dummy",
            staleness_days=90,
            chunk_tokens=32,
            top_k=8,
            min_relevance=0.35,
            merge_adjacent_window=0,
            embedding_batch_size=2,
        )
        index = self.indexer_module.KnowledgeIndex(types.SimpleNamespace(**{**settings, **overrides}))
        self.addCleanup(index.close)
        return index

    def write(self, rel: str, content: str | bytes) -> None:
        path = self.wiki / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else content.encode("utf-8"))

    def stored(self, index) -> dict[str, str]:
        """Every stored text by id; the manifest must name exactly these."""
        records = index.collection.records
        named = {i for record in index._read_manifest()["files"].values() for i in record["chunk_ids"]}
        self.assertEqual(set(records), named)
        return {record_id: document for record_id, (document, _) in records.items()}

    def fail_embedding_at(self, index, call: int):
        real = index.provider.embed
        calls = []

        def embed(texts):
            calls.append(texts)
            if len(calls) == call:
                raise RuntimeError("embedding failed")
            return real(texts)

        return patch.object(index.provider, "embed", embed)


class InvalidNoteTests(RealFrontmatterTestCase):
    INVALID = {
        "yaml.md": (b"---\nid: x\ntitle: Foo: bar\n---\n# T\n", "invalid_frontmatter", "line 3"),
        "at.md": (b"---\nowner: @team\n---\n# T\n", "invalid_frontmatter", "line 2"),
        "date.md": (b"---\nlast_verified: 2026-13-45\n---\n# T\n", "invalid_frontmatter", "month"),
        "key.md": (b"---\n404: x\n---\n# T\n", "invalid_frontmatter", "keys"),
        "cycle.md": (b"---\na: &a [*a]\n---\n# T\n", "invalid_frontmatter", "nested"),
        "bytes.md": ("---\nid: x\n---\n# Caf\u00e9\n".encode("latin-1"), "unreadable_note", "UTF-8"),
        "digits.md": (b"---\nid: x\nsize: 0x" + b"f" * 5000 + b"\n---\n# T\n", "unindexable_note", "digits"),
    }

    def assert_reported(self, index, expected: set[str]) -> None:
        invalid = index.invalid_notes()
        self.assertEqual(set(invalid), expected)
        report = index.schema_report()
        files = {entry["source_file"]: entry for entry in report["files"]}
        for rel in expected:
            _, code, text = self.INVALID[rel]
            self.assertIn(text, invalid[rel])
            self.assertNotIn(self.root.name, invalid[rel])
            self.assertLess(len(invalid[rel]), 200)
            self.assertEqual(
                [(issue["severity"], issue["code"]) for issue in files[rel]["issues"]], [("error", code)]
            )
            self.assertIn(invalid[rel], files[rel]["issues"][0]["message"])
        self.assertEqual(report["summary"]["files_with_errors"], len(expected))

    def test_invalid_notes_are_skipped_and_reported(self) -> None:
        self.write("a.md", note("a"))
        self.write("z.md", note("z"))
        for rel, (content, _, _) in self.INVALID.items():
            self.write(rel, content)
        index = self.make_index()
        self.assertEqual(index.invalid_notes(), {})
        result = index.reindex()
        self.assertEqual((result["changed"], result["total_files"]), (2, 2))
        self.assertEqual(index.list_docs(), ["a.md", "z.md"])
        self.assert_reported(index, set(self.INVALID))
        self.assertEqual(index.schema_report()["total_files"], 9)

    def test_an_entry_goes_with_its_note_and_returns_when_it_is_fixed(self) -> None:
        for targeted in (True, False):
            with self.subTest(targeted=targeted):
                self.write("a.md", note("a"))
                self.write("yaml.md", note("y", "Good text."))
                index = self.make_index()
                run = (lambda: index.reindex_paths({"yaml.md"})) if targeted else index.reindex
                index.reindex()
                self.write("yaml.md", self.INVALID["yaml.md"][0])
                self.assertEqual(run()["removed"], 1)
                self.assertEqual(index.list_docs(), ["a.md"])
                self.assertFalse([i for i in self.stored(index) if i.startswith("yaml.md")])
                self.assertEqual(index.store.lexical_search(["good"], 5), [])
                self.assert_reported(index, {"yaml.md"})

                self.write("yaml.md", note("y", "Good text."))
                run()
                self.assertEqual(index.invalid_notes(), {})
                self.assertEqual(index.list_docs(), ["a.md", "yaml.md"])

                self.write("yaml.md", self.INVALID["yaml.md"][0])
                run()
                (self.wiki / "yaml.md").unlink()
                run()
                self.assertEqual(index.invalid_notes(), {})

    def test_a_targeted_pass_keeps_other_invalid_notes(self) -> None:
        self.write("a.md", note("a"))
        self.write("yaml.md", self.INVALID["yaml.md"][0])
        index = self.make_index()
        index.reindex()
        self.write("a.md", note("a", "Changed."))
        self.assertEqual(index.reindex_paths({"a.md"})["changed"], 1)
        self.assertEqual(set(index.invalid_notes()), {"yaml.md"})

    def test_nested_keys_that_are_not_text_do_not_stop_the_index(self) -> None:
        self.write("ports.md", "---\nid: p\nports: {80: http, https: 443, 2026-01-01: x}\n---\n# Ports\n\nText.\n")
        index = self.make_index()
        index.reindex()
        self.assertEqual(index.invalid_notes(), {})
        ports = index._read_manifest()["files"]["ports.md"]["frontmatter"]["ports"]
        self.assertEqual(ports, {"80": "http", "https": 443, "2026-01-01": "x"})

    def test_byte_order_mark_does_not_hide_frontmatter(self) -> None:
        self.write("bom.md", b"\xef\xbb\xbf" + note("bom").encode("utf-8"))
        index = self.make_index()
        index.reindex()
        self.assertEqual(index._read_manifest()["files"]["bom.md"]["frontmatter"]["id"], "bom")
        self.assertEqual(index.schema_report()["files"][0]["note_id"], "bom")


@contextmanager
def held(path: Path):
    """Keep a file unreadable the way the system does it: a real lock, or no permission."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        create = ctypes.WinDLL("kernel32", use_last_error=True).CreateFileW
        create.restype = wintypes.HANDLE
        create.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
            wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
        ]
        # GENERIC_READ, shared with nobody, OPEN_EXISTING
        handle = create(str(path), 0x80000000, 0, None, 3, 0, None)
        if handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            yield
        finally:
            close = ctypes.WinDLL("kernel32").CloseHandle
            close.argtypes = [wintypes.HANDLE]
            close(handle)
    else:
        mode = stat.S_IMODE(path.stat().st_mode)
        path.chmod(0)
        try:
            yield
        finally:
            path.chmod(mode)


@unittest.skipIf(getattr(os, "geteuid", lambda: 1)() == 0, "root can read every file")
class TemporarilyUnreadableNoteTests(RealFrontmatterTestCase):
    """Editors, virus scanners and sync clients hold files for a moment."""

    def runs(self, index):
        yield "full", index.reindex
        yield "targeted", lambda: index.reindex_paths({"a.md", "b.md"})

    def test_its_entry_stays_and_other_notes_are_indexed(self) -> None:
        self.write("a.md", note("a", "Original text."))
        self.write("b.md", note("b"))
        index = self.make_index()
        index.reindex()
        for name, run in self.runs(index):
            with self.subTest(name):
                self.write("a.md", note("a", "Original text."))
                run()
                before = {i: text for i, text in self.stored(index).items() if i.startswith("a.md")}
                self.write("a.md", note("a", f"Edited {name}."))
                self.write("b.md", note("b", f"Edited {name}."))
                with held(self.wiki / "a.md"):
                    result = run()
                    report = index.schema_report()
                self.assertEqual((result["changed"], result["removed"]), (1, 0))
                stored = self.stored(index)
                self.assertEqual({i: t for i, t in stored.items() if i.startswith("a.md")}, before)
                self.assertTrue([t for i, t in stored.items() if i.startswith("b.md") and f"Edited {name}." in t])
                self.assertEqual(index.store.lexical_search(["original"], 5)[0][0].split("::")[0], "a.md")

                self.assertEqual(index.unreadable_notes(), {"a.md"})
                reason = index.invalid_notes()["a.md"]
                self.assertIn("temporarily unreadable: Permission denied", reason)
                self.assertIn("last indexed text", reason)
                self.assertNotIn(self.root.name, reason)
                entry = next(file for file in report["files"] if file["source_file"] == "a.md")
                self.assertEqual([issue["code"] for issue in entry["issues"]], ["temporarily_unreadable"])
                self.assertNotIn("not indexed", entry["issues"][0]["message"])

                # Nothing about the file changed when it was released; the retry finds it.
                self.assertEqual(index.reindex_paths({"a.md"})["changed"], 1)
                self.assertEqual((index.unreadable_notes(), index.invalid_notes()), (set(), {}))
                self.assertTrue([t for t in self.stored(index).values() if f"Edited {name}." in t])

    def test_a_note_never_indexed_is_kept_for_the_retry(self) -> None:
        self.write("a.md", note("a"))
        self.write("b.md", note("b"))
        index = self.make_index()
        with held(self.wiki / "a.md"):
            self.assertEqual(index.reindex()["changed"], 1)
            self.assertEqual(index.list_docs(), ["b.md"])
            self.assertEqual(index.unreadable_notes(), {"a.md"})
            self.assertNotIn("last indexed text", index.invalid_notes()["a.md"])
            index.reindex_paths({"b.md"})
            self.assertEqual(index.unreadable_notes(), {"a.md"}, "other work does not forget it")
        index.reindex_paths({"a.md"})
        self.assertEqual(index.list_docs(), ["a.md", "b.md"])

    def test_a_deleted_note_is_no_longer_waited_for(self) -> None:
        self.write("a.md", note("a"))
        index = self.make_index()
        index.reindex()
        with held(self.wiki / "a.md"):
            index.reindex()
        (self.wiki / "a.md").unlink()
        index.reindex_paths({"a.md"})
        self.assertEqual((index.unreadable_notes(), index.list_docs()), (set(), []))

    def test_a_restart_while_or_after_a_note_is_held(self) -> None:
        for still_held in (True, False):
            with self.subTest(still_held=still_held):
                self.write("a.md", note("a", "Original text."))
                index = self.make_index()
                index.reindex()
                self.write("a.md", note("a", "Edited text."))
                with held(self.wiki / "a.md"):
                    index.reindex()
                    index.close()
                    index = self.make_index()
                    if still_held:
                        index.reindex()
                        self.assertEqual(index.list_docs(), ["a.md"])
                        self.assertEqual(index.unreadable_notes(), {"a.md"})
                index.reindex()
                self.assertTrue([text for text in self.stored(index).values() if "Edited text." in text])

    def test_a_note_held_after_an_interrupted_pass_is_still_repaired(self) -> None:
        self.write("a.md", note("a", "Original text, " * 30))
        index = self.make_index()
        index.reindex()
        before = self.stored(index)
        self.write("a.md", note("a", "Edited text, " * 30))
        with self.fail_embedding_at(index, 3), self.assertRaises(RuntimeError):
            index.reindex()
        self.write("a.md", note("a", "Original text, " * 30))
        for run in (index.reindex, lambda: index.reindex_paths({"a.md"})):
            with held(self.wiki / "a.md"):
                run()
        index.reindex()  # the text is the one in the manifest, its vectors are not
        self.assertEqual(self.stored(index), before)

    def test_a_rebuild_from_nothing_waits_for_a_held_note(self) -> None:
        self.write("a.md", note("a"))
        self.write("b.md", note("b"))
        index = self.make_index()
        index.reindex()
        with held(self.wiki / "a.md"):
            index._reset_vector_store()
            index.reindex()
            self.assertEqual((index.list_docs(), index.unreadable_notes()), (["b.md"], {"a.md"}))
        index.reindex_paths({"a.md"})
        self.assertEqual(index.list_docs(), ["a.md", "b.md"])

    def test_relations_of_a_held_note_are_named_as_unchecked(self) -> None:
        self.write("a.md", note("a"))
        self.write("b.md", note("b"))
        index = self.make_index()
        with held(self.wiki / "b.md"):
            self.assertEqual(index.delete_doc("a.md")["unchecked_notes"], ["b.md"])


class OneNoteOrAllTests(RealFrontmatterTestCase):
    """What goes wrong with one note stays with it; what every note needs still fails the pass."""

    def setUp(self) -> None:
        super().setUp()
        self.write("a.md", note("a"))
        self.write("odd.md", note("odd"))
        self.write("z.md", note("z"))
        self.index = self.make_index()

    def raise_for_odd(self, target, name, error):
        real = getattr(target, name)

        def method(*args, **kwargs):
            if "odd" in repr(args) + repr(kwargs):
                raise error
            return real(*args, **kwargs)

        return patch.object(target, name, method)

    def test_any_failure_to_build_one_entry_belongs_to_that_note(self) -> None:
        secret = str(self.wiki / "odd.md")
        for error in (
            ValueError("embedded null byte"), KeyError("x"), TypeError(f"bad {secret}"), AssertionError(),
            RecursionError("maximum recursion depth exceeded"), OSError(7, "Argument list too long", secret),
            UnicodeEncodeError("utf-8", "\ud800", 0, 1, "surrogates not allowed"),
        ):
            for run in (self.index.reindex, lambda: self.index.reindex_paths({"a.md", "odd.md", "z.md"})):
                with self.subTest(error=error):
                    self.write("odd.md", note("odd", f"Edited before {error!r} {run}."))
                    with self.raise_for_odd(self.index, "compile_context_packet", error):
                        with self.assertLogs("kb_service.indexer", level="WARNING"):
                            run()
                        report = self.index.schema_report()
                    self.assertEqual(self.index.list_docs(), ["a.md", "z.md"])
                    self.assertEqual(set(self.index.invalid_notes()), {"odd.md"})
                    self.assertIn(type(error).__name__, self.index.invalid_notes()["odd.md"])
                    self.assertNotIn(self.root.name, self.index.invalid_notes()["odd.md"])
                    self.assertEqual(self.index.unreadable_notes(), set())
                    codes = {f["source_file"]: [i["code"] for i in f["issues"]] for f in report["files"]}
                    self.assertEqual(codes["odd.md"], ["unindexable_note"])
                    self.index.reindex()
                    self.assertEqual(self.index.invalid_notes(), {})

    def test_a_shared_part_that_fails_still_fails_the_pass(self) -> None:
        def failing(target, name, error):
            return patch.object(target, name, Mock(side_effect=error))

        index = self.index
        index.reindex()
        before = self.stored(index)
        self.write("odd.md", note("odd", "Edited."))
        compile_packet = "compile_context_packet"
        for case in (
            failing(index.provider, "embed", RuntimeError("model")),
            failing(index.provider, "token_count", ValueError("tokenizer")),
            failing(index, compile_packet, MemoryError()),
            failing(index, compile_packet, sqlite3.OperationalError("disk I/O error")),
            failing(index, compile_packet, OSError(28, "No space left on device")),
            failing(index, compile_packet, OSError(24, "Too many open files")),
            failing(index.store, "mark_unfinished", sqlite3.OperationalError("database or disk is full")),
            failing(index.collection, "add", RuntimeError("vector store")),
        ):
            with self.subTest(case=case.attribute), case, self.assertRaises(Exception):
                index.reindex()
            self.assertEqual(index.list_docs(), ["a.md", "odd.md", "z.md"])
            self.assertEqual(index.invalid_notes(), {})
        index.reindex()
        self.assertTrue([text for text in self.stored(index).values() if "Edited." in text])
        self.assertEqual(set(before) - set(self.stored(index)), set())

    def test_odd_commits_and_numbers_do_not_stop_the_others(self) -> None:
        subprocess.run(["git", "init", "-q", str(self.root)], check=True, capture_output=True)
        block = '---\nid: c\nverification:\n  result: confirmed\n  commit: {}\n---\n# C\n\n## Evidence\n- src/a.py\n'
        for value in ('"\\0"', '"' + "a" * 200_000 + '"', "0x" + "f" * 5000, "!!binary aGk=", "{a: 1}", '"\\ud800"'):
            self.write("odd.md", block.format(value))
            with self.subTest(value=value[:12]):
                self.index.reindex()
                self.index.verification_queue()
                self.index.schema_report()
                self.assertLessEqual({"a.md", "z.md"}, set(self.index.list_docs()))

    @unittest.skipIf(os.name == "nt", "Windows names are always text")
    def test_a_file_name_that_is_not_text_is_named_readably(self) -> None:
        name = os.fsencode(str(self.wiki)) + b"/caf\xe9.md"
        with open(name, "wb") as stream:
            stream.write(note("x").encode())
        self.index.reindex()
        self.index.reindex_paths({"a.md"})
        self.assertEqual(list(self.index.invalid_notes()), ["caf\\udce9.md"])
        json.dumps([self.index.invalid_notes(), self.index.schema_report()], ensure_ascii=False).encode("utf-8")


class InterruptedPassTests(RealFrontmatterTestCase):
    def test_a_failed_pass_keeps_untouched_notes_searchable(self) -> None:
        for name in "abc":
            self.write(f"{name}.md", note(name))
        index = self.make_index()
        index.reindex()
        before = self.stored(index)
        for name in "abc":
            self.write(f"{name}.md", note(name, "Edited text."))
        with self.fail_embedding_at(index, 1), self.assertRaisesRegex(RuntimeError, "embedding failed"):
            index.reindex()
        self.assertEqual(self.stored(index), before)

    def test_the_same_request_repairs_a_note_that_went_back_to_its_old_text(self) -> None:
        for targeted in (True, False):
            for call in (1, 2, 3):
                with self.subTest(targeted=targeted, call=call):
                    self.write("a.md", note("a"))
                    index = self.make_index()
                    run = (lambda: index.reindex_paths({"a.md"})) if targeted else index.reindex
                    index.reindex()
                    before = self.stored(index)
                    self.write("a.md", note("a", "Edited text, " * 30))
                    with self.fail_embedding_at(index, call), self.assertRaises(RuntimeError):
                        run()
                    self.write("a.md", note("a"))
                    run()
                    self.assertEqual(self.stored(index), before)

    def test_an_interrupted_first_pass_then_an_edit_leaves_no_old_text(self) -> None:
        self.write("a.md", note("a", "obsolete words " * 40))
        self.write("b.md", note("b"))
        index = self.make_index()
        with self.fail_embedding_at(index, 3), self.assertRaises(RuntimeError):
            index.reindex()
        self.assertTrue(index.collection.records)
        self.write("a.md", note("a", "New text."))
        index.close()
        index = self.make_index()  # as after a restart
        index.reindex()
        self.assertFalse([text for text in self.stored(index).values() if "obsolete" in text])

    def test_an_interrupted_first_pass_then_a_delete_leaves_no_old_text(self) -> None:
        for targeted in (True, False):
            with self.subTest(targeted=targeted):
                self.write("a.md", note("a", "obsolete words " * 40))
                self.write("b.md", note("b"))
                index = self.make_index()
                index.reindex_paths({"b.md"})
                with self.fail_embedding_at(index, 3), self.assertRaises(RuntimeError):
                    index.reindex()
                (self.wiki / "a.md").unlink()
                index.reindex_paths({"b.md"}) if targeted else index.reindex()
                self.assertFalse([i for i in self.stored(index) if i.startswith("a.md")])

    def test_vectors_left_by_an_older_version_are_replaced_with_the_note(self) -> None:
        self.write("a.md", note("a"))
        index = self.make_index()
        index.collection.add(
            ids=["a.md::packet::0", "a.md::chunk::99"],
            documents=["obsolete", "obsolete"],
            metadatas=[{"source_file": "a.md"}] * 2,
        )
        index.reindex()
        self.assertNotIn("obsolete", self.stored(index).values())

    def test_a_note_that_became_empty_loses_its_vectors(self) -> None:
        self.write("a.md", note("a"))
        index = self.make_index()
        index.reindex()
        self.write("a.md", "")
        index.reindex()
        self.assertEqual(self.stored(index), {})


class ReadTimeTrustTests(RealFrontmatterTestCase):
    def days_later(self, days: int):
        real = date

        class Later(real):
            @classmethod
            def today(cls):
                return real.today() + timedelta(days=days)

        return patch.object(self.indexer_module, "date", Later)

    def packet(self, index, **kwargs) -> dict:
        return next(r.context_packet for r in index.search("a", **kwargs) if r.record_type == "packet")

    def test_freshness_follows_the_calendar_not_the_last_pass(self) -> None:
        self.write("a.md", note("a"))
        index = self.make_index()
        index.reindex()
        today = self.packet(index)
        self.assertEqual((today["freshness_state"], today["verification_required"]), ("current", False))
        with self.days_later(91):
            later = self.packet(index)
        self.assertEqual(later["freshness_state"], "stale")
        self.assertIs(later["verification_required"], True)
        self.assertIs(later["needs_verification"], True)
        self.assertEqual(later["gaps"], ["last_verified exceeds staleness threshold"])

    def test_a_stale_packet_ranks_lower_from_the_day_it_is_stale(self) -> None:
        self.write("a.md", note("a"))
        index = self.make_index()
        index.reindex()
        score = {r.record_type: r.score for r in index.search("zzz")}["packet"]
        with self.days_later(91):
            stale = {r.record_type: r.score for r in index.search("zzz")}["packet"]
        self.assertAlmostEqual(score - stale, 0.03)

    def test_age_of_a_pending_note_follows_the_calendar(self) -> None:
        index = self.make_index()
        index.capture(title="a", context="c", findings=["f"], path="a.md")
        index.reindex()
        self.assertIn("pending candidate; not verified", self.packet(index)["gaps"])
        with self.days_later(8):
            gaps = self.packet(index)["gaps"]
        self.assertIn("pending for 8 days; verify and promote or delete it", gaps)
        self.assertNotIn("pending candidate; not verified", gaps)

    GLOSSARY = "---\nid: g\nkind: glossary\nstatus: active\nlast_verified: {}\n---\n# G\n\n## Terms\n- a: b\n\n## Aliases\n- c\n\n## Retrieval hints\n- g\n{}"

    def test_a_kind_without_evidence_section_does_not_owe_evidence(self) -> None:
        today = date.today().isoformat()
        self.write("g.md", self.GLOSSARY.format(today, ""))
        self.write("claims.md", self.GLOSSARY.format(today, "\n## Evidence\n- src/gone.py\n"))
        self.write("rule.md", note("r").replace("- src/a.py", ""))
        index = self.make_index()
        index.reindex()
        files = {entry["source_file"]: entry for entry in index.schema_report()["files"]}
        self.assertEqual(files["g.md"]["evidence_state"], "not_required")
        self.assertEqual((files["g.md"]["verification_required"], files["g.md"]["gaps"]), (False, []))
        # Evidence that is named must exist, and kinds that need it still need it.
        self.assertEqual(files["claims.md"]["evidence_state"], "missing")
        self.assertTrue(files["claims.md"]["verification_required"])
        self.assertEqual(files["rule.md"]["evidence_state"], "missing")
        self.assertIn("evidence not provided", files["rule.md"]["gaps"])

    def test_a_packet_stored_by_an_older_version_gets_the_same_trust(self) -> None:
        self.write("a.md", self.GLOSSARY.format(date.today().isoformat(), ""))
        index = self.make_index()
        index.reindex()
        document, meta = index.collection.records["a.md::packet::0"]
        old = {
            **json.loads(meta["context_packet"]),
            "evidence_state": "missing",
            "gaps": ["evidence not provided"],
            "verification_required": True,
            "needs_verification": True,
        }
        index.collection.records["a.md::packet::0"] = (document, {**meta, "context_packet": json.dumps(old)})
        packet = self.packet(index)
        self.assertEqual(
            (packet["evidence_state"], packet["gaps"], packet["verification_required"]), ("not_required", [], False)
        )


class NotePathTests(RealFrontmatterTestCase):
    def test_paths_no_system_can_share_are_not_created(self) -> None:
        index = self.make_index()
        index.write_doc("ok.md", "text")
        for path in (
            "CON.md", "nul.txt.md", "sub/aux/x.md", "com1.md", "Lpt9 .md", "a:b.md", "tab\there.md",
            "new\nline.md", "del\x7f.md", "dir./x.md", "dir /x.md", "n" * 250 + ".md", "wiki://tree/x.md",
        ):
            with self.subTest(path=path):
                with self.assertRaisesRegex(ValueError, "path"):
                    index.write_doc(path, "text")
                with self.assertRaisesRegex(ValueError, "path"):
                    index.capture(title="t", context="c", findings=[], path=path)
                with self.assertRaisesRegex(ValueError, "path"):
                    index.rename_doc("ok.md", path)
        self.assertEqual([p.name for p in self.wiki.rglob("*")], ["ok.md"])
        for path in ("console.md", "v1.2 notes.md", "[id].md", "com10.md"):
            self.assertEqual(index.write_doc(path, "text")["path"], path)

    @unittest.skipIf(os.name == "nt", "Windows cannot hold such a file")
    def test_an_existing_note_with_such_a_name_stays_usable(self) -> None:
        self.write("note: b.md", "old text")
        index = self.make_index()
        self.assertEqual(index.read_doc("note: b.md")["content"], "old text")
        self.assertEqual(index.edit_doc("note: b.md", "old", "new")["status"], "ok")
        self.assertEqual(index.rename_doc("note: b.md", "ab.md")["status"], "ok")

    def test_resource_uris_name_the_note(self) -> None:
        index = self.make_index()
        self.assertEqual(index.write_doc("wiki://notes/sub/a%20b.md", "text")["path"], "sub/a b.md")
        self.assertEqual(index.read_doc("wiki://notes/sub/a%20b.md")["content"], "text")
        self.assertEqual(index.read_doc("sub/a b.md")["content"], "text")
        with self.assertRaises(ValueError):
            index.read_doc("wiki://notes/%2e%2e/secret.md")
        index.reindex()
        self.assertEqual(index.tree(path_prefix="wiki://notes/sub")["total_notes"], 1)

    def test_errors_do_not_show_container_paths(self) -> None:
        (self.wiki / "d.md").mkdir()
        self.write("a.md", "text")
        index = self.make_index()
        denied = PermissionError(13, "Permission denied", str(self.wiki / "a.md"))
        calls = [
            lambda: index.read_doc("gone.md"),
            lambda: index.read_doc("d.md"),
            lambda: index.write_doc("d.md", "text"),
            lambda: index.write_doc("a.md/b.md", "text"),
        ]
        for number, call in enumerate(calls):
            with self.subTest(number=number), self.assertRaises((OSError, ValueError)) as caught:
                call()
            self.assertNotIn(self.root.name, str(caught.exception))
        with patch.object(self.indexer_module, "atomic_write_text", side_effect=denied):
            for call in (
                lambda: index.write_doc("a.md", "x"),
                lambda: index.edit_doc("a.md", "text", "x"),
            ):
                with self.assertRaises(PermissionError) as caught:
                    call()
                self.assertEqual(str(caught.exception), "[Errno 13] Permission denied")
        with self.assertRaisesRegex(FileNotFoundError, "note not found: gone.md"):
            index.read_doc("gone.md")

    def test_a_folder_is_not_a_note(self) -> None:
        (self.wiki / "d.md").mkdir()
        index = self.make_index()
        for result in (
            index.rename_doc("d.md", "e.md"),
            index.delete_doc("d.md"),
            index.edit_doc("d.md", "a", "b"),
            index.verify_doc("d.md", "confirmed", "x"),
        ):
            self.assertEqual((result["status"], result["reason"]), ("conflict", "not_found"))
        self.assertTrue((self.wiki / "d.md").is_dir())

    def test_the_name_on_disk_counts_whatever_the_case(self) -> None:
        self.write("rules/linked.md", "text")
        if not (self.wiki / "RULES").exists():
            self.skipTest("case-sensitive file system")
        self.write("map.md", "[[rules/linked]]")
        index = self.make_index()
        # A Linux container on a Windows or macOS folder: resolve() keeps the typed case.
        lexical = lambda path, strict=False: Path(os.path.abspath(path))  # noqa: E731
        with patch.object(Path, "resolve", lexical):
            self.assertEqual(index.read_doc("Rules/LINKED.md")["path"], "rules/linked.md")
            result = index.delete_doc("rules/LINKED.md")
            self.assertEqual((result["reason"], result["path"]), ("inbound_links_exist", "rules/linked.md"))
            self.assertEqual(index.write_doc("RULES/new.md", "text")["path"], "rules/new.md")


class OddLinkTests(RealFrontmatterTestCase):
    def test_links_without_a_name_are_reported_as_broken(self) -> None:
        self.write("a.md", note("a") + "\n[[.]] [[..]] [[./]] [[/]] [[#part]] [[|x]] [[a]] [[C:]]\n")
        self.write("b.md", note("b"))
        index = self.make_index()
        index.reindex()
        entry = next(file for file in index.schema_report()["files"] if file["source_file"] == "a.md")
        self.assertIn(".", entry["broken_links"])
        self.assertNotIn("a", entry["broken_links"])
        self.assertEqual(index.delete_doc("b.md")["status"], "ok")


class InboundReferenceTests(RealFrontmatterTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.write("rules/up.md", "# Up\n")

    def outcomes(self, index):
        yield index.delete_doc("rules/up.md")
        yield index.rename_doc("rules/up.md", "rules/new.md")

    def test_relations_block_delete_and_rename(self) -> None:
        self.write("dep.md", "---\nid: d\nrelations:\n  - depends_on: rules/up.md\n---\n# D\n")
        self.write("short.md", "---\nrelations:\n  - affects: rules/up\n---\n# S\n")
        self.write("link.md", "[[rules/up]]")
        self.write("other.md", "---\nrelations:\n  - depends_on: dep.md\napplies_to: [rules/up.md]\n---\n# O\n")
        index = self.make_index()
        for result in self.outcomes(index):
            self.assertEqual((result["status"], result["reason"]), ("conflict", "inbound_links_exist"))
            self.assertEqual(result["inbound_links"], ["dep.md", "link.md", "short.md"])
            self.assertEqual(
                result["inbound_relations"],
                [{"source": "dep.md", "type": "depends_on"}, {"source": "short.md", "type": "affects"}],
            )
        self.assertTrue((self.wiki / "rules/up.md").exists())

    def test_a_note_does_not_block_itself(self) -> None:
        self.write("rules/up.md", "---\nrelations:\n  - depends_on: rules/up.md\n---\n[[rules/up]]\n")
        self.assertEqual(self.make_index().delete_doc("rules/up.md")["status"], "ok")

    def test_markdown_links_are_named_but_do_not_block(self) -> None:
        self.write("notes/see.md", "[up](../rules/up.md#part)")
        self.write("notes/plain.md", "rules/up.md")
        result = self.make_index().rename_doc("rules/up.md", "rules/new.md")
        self.assertEqual((result["status"], result["markdown_links"]), ("ok", ["notes/see.md"]))

    def test_a_note_that_cannot_be_read_does_not_block_the_others(self) -> None:
        self.write("bytes.md", "Caf\u00e9 [[rules/up]]".encode("latin-1"))
        self.write("yaml.md", "---\nrelations: a: b\n---\n# Y\n")
        index = self.make_index()
        refused = index.delete_doc("rules/up.md")
        self.assertEqual((refused["inbound_links"], refused["unchecked_notes"]), (["bytes.md"], ["yaml.md"]))
        (self.wiki / "bytes.md").unlink()
        self.assertEqual(
            index.rename_doc("rules/up.md", "rules/new.md"),
            {
                "status": "ok",
                "source_path": "rules/up.md",
                "destination_path": "rules/new.md",
                "unchecked_notes": ["yaml.md"],
            },
        )
        self.assertEqual(index.delete_doc("rules/new.md")["unchecked_notes"], ["yaml.md"])


class VerifyConflictTests(RealFrontmatterTestCase):
    def assert_refused(self, reason: str) -> None:
        before = (self.wiki / "a.md").read_bytes()
        self.assertEqual(
            self.make_index().verify_doc("a.md", "confirmed", "x"),
            {"status": "conflict", "reason": reason, "path": "a.md"},
        )
        self.assertEqual((self.wiki / "a.md").read_bytes(), before)

    def test_frontmatter_that_cannot_be_updated_is_a_conflict(self) -> None:
        for content in ("---\ntitle: a: b\n---\n# A\n", "---\n404: x\n---\n# A\n", "---\nd: 2026-13-45\n---\n"):
            with self.subTest(content=content):
                self.write("a.md", content)
                self.assert_refused("invalid_frontmatter")
        self.write("a.md", note("a"))
        with patch.object(self.indexer_module, "render_frontmatter_update", side_effect=ValueError("invalid_frontmatter")):
            self.assert_refused("invalid_frontmatter")
        with patch.object(self.indexer_module, "render_frontmatter_update", side_effect=ValueError("other")):
            with self.assertRaisesRegex(ValueError, "other"):
                self.make_index().verify_doc("a.md", "confirmed", "x")

    def test_unreadable_head_is_a_conflict(self) -> None:
        self.write("a.md", note("a"))
        (self.root / ".git").write_text("gitdir: /missing/worktrees/tree\n", encoding="utf-8")
        self.assert_refused("git_head_unreadable")

    def test_a_repository_without_commits_is_a_conflict(self) -> None:
        self.write("a.md", note("a"))
        subprocess.run(["git", "init", "-q", str(self.root)], check=True, capture_output=True)
        self.assert_refused("git_head_unreadable")


class CaptureTests(RealFrontmatterTestCase):
    def test_every_scalar_survives_yaml(self) -> None:
        values = [
            "**/*.ts", "@scope/pkg", "[id].tsx", "%x", "!neg", "`tick`", "a: b", "#tag", "yes", "null", "123",
            "2026-01-01", "- dash", "it's", 'say "hi"', "a, b", "{x}", "caf\u00e9 \U0001f600", "&a", "*a", "~", "trailing:",
            "src/plain.py",
        ]
        index = self.make_index()
        result = index.capture(title="null", context="c", findings=["f"], applies_to=[*values, " two\nlines ", ""])
        metadata = real_frontmatter.loads(index.read_doc(result["path"])["content"]).metadata
        self.assertEqual(metadata["applies_to"], [*values, "two lines"])
        self.assertEqual((metadata["id"], metadata["status"]), ("null", "pending"))
        self.assertIn("\n  - src/plain.py\n", index.read_doc(result["path"])["content"])
        index.reindex()
        self.assertEqual(index.invalid_notes(), {})

    def test_any_title_gives_a_usable_name(self) -> None:
        index = self.make_index()
        self.assertEqual(index.capture(title="Проверка кэша", context="", findings=[])["path"], "investigations/проверка-кэша.md")
        for title in ("word " * 80, "слово " * 80):
            for _ in range(2):
                result = index.capture(title=title, context="", findings=[])
                self.assertEqual(result["status"], "ok")
                self.assertLessEqual(len(result["path"].encode("utf-8")), 150)
        self.assertEqual(index.capture(title="!!!", context="", findings=[])["path"], "investigations/capture.md")
        for title, name in (("CON", "con-note"), ("com1", "com1-note"), ("LPT\u00b2", "lpt\u00b2-note"), ("Console", "console")):
            self.assertEqual(index.capture(title=title, context="", findings=[])["path"], f"investigations/{name}.md")


class TreeDepthTests(RealFrontmatterTestCase):
    def test_deeper_folders_become_counts(self) -> None:
        for path in ("top.md", "a/one.md", "a/b/two.md", "a/b/c/three.md", "d/four.md"):
            self.write(path, note("n"))
        index = self.make_index()
        index.reindex()

        def shape(node):
            if node["type"] == "note":
                return node["path"]
            if "note_count" in node:
                self.assertEqual(node["children"], [])
                return node["name"], node["note_count"]
            return node["name"], [shape(child) for child in node["children"]]

        def tree(**kwargs):
            result = index.tree(**kwargs)
            return result["total_notes"], shape(result["tree"])[1]

        self.assertEqual(tree(max_depth=0), (5, [("a", 3), ("d", 1), "top.md"]))
        self.assertEqual(
            tree(max_depth=1), (5, [("a", [("b", 2), "a/one.md"]), ("d", ["d/four.md"]), "top.md"])
        )
        self.assertEqual(tree(path_prefix="a", max_depth=0), (3, [("b", 2), "a/one.md"]))
        self.assertEqual(tree(max_depth=9), tree())


if __name__ == "__main__":
    unittest.main()
