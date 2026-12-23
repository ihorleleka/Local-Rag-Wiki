from __future__ import annotations

import importlib
import importlib.util
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

sys.path.insert(0, str(ROOT / "tests"))
from support_tmp import TemporaryDirectory  # noqa: E402


class StatefulCollection:
    """In-memory Chroma stand-in that stores adds and serves get()/query()."""

    def __init__(self) -> None:
        self.records: dict[str, dict] = {}
        self.dense_ids: list[str] = []
        self.dense_distance = 0.2
        self.query_calls: list[dict] = []

    def add(self, ids, embeddings=None, documents=None, metadatas=None):
        for position, doc_id in enumerate(ids):
            self.records[doc_id] = {
                "document": documents[position],
                "metadata": metadatas[position],
            }

    def delete(self, ids=None, where=None):
        for doc_id in ids or []:
            self.records.pop(doc_id, None)
        if where:
            for doc_id in [i for i, r in self.records.items() if self._matches(r["metadata"], where)]:
                del self.records[doc_id]

    def get(self, ids=None, include=None):
        selected = list(self.records) if ids is None else list(ids)
        got_ids, docs, metas = [], [], []
        for doc_id in selected:
            record = self.records.get(doc_id)
            if record is None:
                continue
            got_ids.append(doc_id)
            docs.append(record["document"])
            metas.append(record["metadata"])
        return {"ids": got_ids, "documents": docs, "metadatas": metas}

    @staticmethod
    def _matches(metadata: dict, where: dict | None) -> bool:
        """The subset of Chroma's where grammar the service uses."""
        if not where:
            return True
        for key, condition in where.items():
            if key == "$and":
                if not all(StatefulCollection._matches(metadata, c) for c in condition):
                    return False
                continue
            (operator, operand), = condition.items()
            if operator == "$in":
                if metadata.get(key) not in operand:
                    return False
            elif operator == "$nin":
                # Chroma keeps records that lack the key.
                if key in metadata and metadata[key] in operand:
                    return False
            else:
                raise AssertionError(f"unsupported operator {operator}")
        return True

    def query(self, query_embeddings=None, n_results=None, include=None, where=None):
        self.query_calls.append({"n_results": n_results, "where": where})
        limit = n_results or len(self.dense_ids)
        ids = [
            doc_id
            for doc_id in self.dense_ids
            if doc_id in self.records and self._matches(self.records[doc_id]["metadata"], where)
        ][:limit]
        docs = [self.records[doc_id]["document"] for doc_id in ids]
        metas = [self.records[doc_id]["metadata"] for doc_id in ids]
        distances = [self.dense_distance for _ in ids]
        return {
            "ids": [ids],
            "documents": [docs],
            "metadatas": [metas],
            "distances": [distances],
        }


class StatefulClient:
    shared = StatefulCollection()

    def __init__(self, path):
        self.path = path

    def get_or_create_collection(self, *args, **kwargs):
        return StatefulClient.shared

    def list_collections(self):
        return []


class DummyProvider:
    def __init__(self, model):
        self.model = model

    def embed(self, texts):
        return [[0.0] for _ in texts]

    @property
    def max_input_tokens(self):
        return 256

    def token_count(self, text):
        return len(text.split()) + 2

    def is_ordinary_word(self, word):
        return word not in {"kubectl", "zfs", "rollback"}

    def truncate_to_tokens(self, text, max_tokens):
        return " ".join(text.split()[:max_tokens])

    def split_to_token_windows(self, text, max_tokens):
        words = text.split()
        return [" ".join(words[start : start + max_tokens]) for start in range(0, len(words), max_tokens)]


def install_fakes():
    chromadb_module = types.ModuleType("chromadb")
    chromadb_module.PersistentClient = StatefulClient
    sys.modules["chromadb"] = chromadb_module

    real_frontmatter = importlib.import_module("frontmatter") if _has_frontmatter() else None
    if real_frontmatter is None:
        frontmatter_module = types.ModuleType("frontmatter")
        frontmatter_module.loads = lambda raw: types.SimpleNamespace(content=raw, metadata={})
        sys.modules["frontmatter"] = frontmatter_module

    embeddings_module = types.ModuleType("kb_service.embeddings")
    embeddings_module.OnnxMiniLmProvider = DummyProvider
    sys.modules["kb_service.embeddings"] = embeddings_module


def _has_frontmatter() -> bool:
    try:
        import frontmatter  # noqa: F401

        return True
    except Exception:
        return False


AUTH_NOTE = """# Authentication

## Use this when
Signing users in.

## Summary
Login sessions rely on rotating refresh tokens.

## Key facts
- Tokens expire hourly.

## Evidence
- src/auth.py

## Retrieval hints
- login
"""

MONGO_NOTE = """# Mongo writes

## Use this when
Handling duplicate key failures.

## Summary
Mongo raises E11000 on duplicate key violations during upsert.

## Key facts
- E11000 duplicate key error means a unique index conflict.

## Evidence
- src/mongo.py

## Retrieval hints
- duplicate key
"""


class StubReranker:
    def __init__(self, order: list[str]) -> None:
        self.order = order
        self.calls: list[tuple[str, list[str]]] = []

    def score(self, query, texts):
        self.calls.append((query, list(texts)))
        # Higher score for texts whose source appears earlier in ``order``.
        scores = []
        for text in texts:
            rank = next(
                (len(self.order) - i for i, name in enumerate(self.order) if name in text),
                0,
            )
            scores.append(float(rank))
        return scores


class HybridSearchTests(unittest.TestCase):
    def setUp(self) -> None:
        install_fakes()
        StatefulClient.shared = StatefulCollection()
        sys.modules.pop("kb_service.indexer", None)
        self.indexer_module = importlib.import_module("kb_service.indexer")

    def _settings(self, root: Path, **overrides):
        wiki_root = root / "wiki"
        base = dict(
            wiki_root=wiki_root,
            repository_root=root,
            kb_root=root / "kb",
            embedding_model="dummy",
            staleness_days=90,
            top_k=8,
            max_top_k=20,
            min_relevance=0.35,
            merge_adjacent_window=0,
            evidence_max_anchors=12,
            note_max_lines=200,
            chunk_tokens=220,
            embedding_batch_size=64,
            hybrid_search=True,
            lexical_candidates=50,
            rrf_k=60,
            dense_weight=1.0,
            lexical_weight=1.0,
            lexical_min_score=0.35,
            evidence_changed_penalty=0.05,
            reranker_enabled=False,
            reranker_model_path="",
            reranker_top_n=20,
        )
        base.update(overrides)
        return types.SimpleNamespace(**base)

    def _build_index(self, root: Path, **overrides):
        wiki_root = root / "wiki"
        wiki_root.mkdir(parents=True, exist_ok=True)
        (wiki_root / "auth.md").write_text(AUTH_NOTE, encoding="utf-8")
        (wiki_root / "mongo.md").write_text(MONGO_NOTE, encoding="utf-8")
        settings = self._settings(root, **overrides)
        index = self.indexer_module.KnowledgeIndex(settings)
        index.reindex()
        # Dense retrieval only surfaces the auth packet, simulating a dense miss
        # of the identifier-heavy mongo note.
        index.collection.dense_ids = ["auth.md::packet::0"]
        return index

    def test_lexical_pass_recovers_identifier_dense_missed(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp))
            results = index.search("E11000 duplicate key")
            sources = {result.source_file for result in results}
            self.assertIn("mongo.md", sources)
            self.assertIn("auth.md", sources)

    def test_dense_only_misses_identifier_when_hybrid_disabled(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp), hybrid_search=False)
            results = index.search("E11000 duplicate key")
            sources = {result.source_file for result in results}
            self.assertNotIn("mongo.md", sources)
            self.assertEqual(sources, {"auth.md"})

    def test_negative_query_stays_a_miss(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp))
            index.collection.dense_ids = []  # dense finds nothing either
            results = index.search("kubernetes ingress helm chart deployment")
            self.assertEqual(results, [])

    def test_single_common_word_lexical_only_is_rejected(self) -> None:
        # "sessions" is a single, non-identifier common word present in auth.md.
        # With dense retrieval finding nothing, the lexical-only admission rule
        # must reject it so a lone shared word cannot fabricate a match.
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp))
            index.collection.dense_ids = []
            results = index.search("sessions")
            self.assertEqual(results, [])

    def test_one_shared_word_does_not_score_a_dense_candidate(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp))
            index.collection.dense_distance = 0.8  # a weak dense hit, below the gate
            self.assertEqual(index.search("kubernetes sessions deployment"), [])
            # Two shared words, or the whole of a one-word query, still count.
            for query in ("rotating sessions", "sessions"):
                self.assertEqual({r.source_file for r in index.search(query)}, {"auth.md"}, query)

    def test_a_name_beside_words_the_note_lacks_finds_the_note(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp))
            (index.settings.wiki_root / "ops.md").write_text(
                "# Ops\n\nLogs go to Loki. Pods restart with kubectl after a rollback. A database migration takes a lock.\n",
                encoding="utf-8",
            )
            index.reindex()
            index.collection.dense_ids = ["ops.md::chunk::0"]
            index.collection.dense_distance = 0.8  # a weak dense hit, below the gate
            for query in ("how do I configure Loki", "loki troubleshooting", "kubectl upgrade", "databse migratoin lock"):
                self.assertEqual({r.source_file for r in index.search(query)}, {"ops.md"}, query)
            for query in ("Terraform lock", "zfs upgrade", "restart Jenkins", "Logs of a sailor", "Jenkins rollback"):
                self.assertEqual(index.search(query), [], query)

    def test_chunk_results_carry_the_packet_of_their_note(self) -> None:
        with TemporaryDirectory() as tmp:
            for window in (0, 1):
                index = self._build_index(Path(tmp), merge_adjacent_window=window)
                (index.settings.wiki_root / "plain.md").write_text("Loose E11000 duplicate prose.\n", encoding="utf-8")
                index.reindex()
                index.collection.dense_ids = ["mongo.md::chunk::0", "auth.md::packet::0", "plain.md::chunk::0"]
                results = {(r.source_file, r.record_type): r for r in index.search("E11000 duplicate key")}
                chunk = results["mongo.md", "chunk"]
                self.assertIsNone(chunk.context_packet)
                self.assertEqual(chunk.canonical_packet["source"], "mongo.md")
                self.assertEqual(chunk.canonical_packet["kind"], "reference")
                packet = results["auth.md", "packet"]
                self.assertEqual(packet.canonical_packet, packet.context_packet)
                # No packet compiles from loose prose; its trust says so.
                trust = results["plain.md", "chunk"].canonical_packet
                self.assertEqual(
                    (trust["source"], trust["schema_health"], trust["freshness_state"], trust["evidence_state"]),
                    ("plain.md", "incomplete", "unknown", "missing"),
                )
                self.assertIs(trust["verification_required"], True)

    def test_evidence_changed_penalty_comes_from_the_settings(self) -> None:
        with TemporaryDirectory() as tmp:
            scores = []
            for penalty in (0.0, 0.2):  # the notes' evidence files do not exist
                index = self._build_index(Path(tmp), evidence_changed_penalty=penalty)
                scores.append(index.search("zzz")[0].score)
            self.assertAlmostEqual(scores[0] - scores[1], 0.2)

    def test_evidence_provenance_is_surfaced_in_packet(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp))
            results = index.search("E11000 duplicate key")
            packets = [r.context_packet for r in results if r.context_packet]
            provenance = [
                entry
                for packet in packets
                for entry in packet.get("evidence_provenance", [])
            ]
            self.assertTrue(provenance)
            targets = {entry["target"] for entry in provenance}
            self.assertTrue(targets & {"src/auth.py", "src/mongo.py"})
            for entry in provenance:
                self.assertIn(entry["state"], {"present", "missing", "modified"})

    def test_reranker_reorders_final_pool(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp))
            index.collection.dense_ids = ["auth.md::packet::0"]
            # Force mongo ahead of auth via the stub cross-encoder.
            index.reranker = StubReranker(order=["mongo.md", "auth.md"])
            results = index.search("E11000 duplicate key")
            self.assertTrue(index.reranker.calls)
            self.assertEqual(results[0].source_file, "mongo.md")


DEPRECATED_NOTE = """---
status: Deprecated
---
# Old mongo writes

## Use this when
Handling duplicate key failures.

## Summary
Mongo raises E11000 on duplicate key violations during upsert.

## Key facts
- E11000 duplicate key error means a unique index conflict.

## Evidence
- src/mongo.py

## Retrieval hints
- duplicate key
"""


class FilterInsideQueryTests(unittest.TestCase):
    setUp = HybridSearchTests.setUp
    _settings = HybridSearchTests._settings
    _build_index = HybridSearchTests._build_index

    def _wiki_index(self, root: Path, files: dict[str, str], **overrides):
        wiki_root = root / "wiki"
        for rel, text in files.items():
            target = wiki_root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
        index = self.indexer_module.KnowledgeIndex(self._settings(root, **overrides))
        index.reindex()
        return index

    def _packet_ids(self, index, prefix: str = ""):
        return sorted(
            doc_id for doc_id in index.collection.records
            if doc_id.startswith(prefix) and "::packet::" in doc_id
        )

    def test_narrow_scope_finds_notes_beyond_the_unfiltered_candidate_window(self) -> None:
        with TemporaryDirectory() as tmp:
            files = {f"other/n{i:02d}.md": AUTH_NOTE for i in range(70)}
            files["team/target.md"] = MONGO_NOTE
            index = self._wiki_index(Path(tmp), files, hybrid_search=False)
            # 70 out-of-scope notes outrank the single in-scope note.
            index.collection.dense_ids = self._packet_ids(index, "other/") + [
                "team/target.md::packet::0"
            ]
            self.assertGreater(len(index.collection.dense_ids), 60)
            results = index.search("duplicate key", path_prefix="team")
            self.assertEqual({r.source_file for r in results}, {"team/target.md"})

    def test_capitalised_deprecated_status_is_excluded(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._wiki_index(
                Path(tmp), {"mongo.md": MONGO_NOTE, "old.md": DEPRECATED_NOTE}
            )
            index.collection.dense_ids = self._packet_ids(index)
            for record in index.collection.records.values():
                if record["metadata"]["source_file"] == "old.md":
                    self.assertEqual(record["metadata"]["note_status"], "deprecated")
            sources = {r.source_file for r in index.search("E11000 duplicate key")}
            self.assertEqual(sources, {"mongo.md"})
            sources = {
                r.source_file
                for r in index.search("E11000 duplicate key", include_inactive=True)
            }
            self.assertIn("old.md", sources)

    def test_empty_scope_is_a_miss_without_querying(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._build_index(Path(tmp))
            before = len(index.collection.query_calls)
            self.assertEqual(index.search("duplicate key", path_prefix="nowhere"), [])
            self.assertEqual(len(index.collection.query_calls), before)

    def test_scope_covering_everything_matches_unscoped(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._wiki_index(
                Path(tmp), {"docs/a.md": AUTH_NOTE, "docs/b.md": MONGO_NOTE}
            )
            index.collection.dense_ids = self._packet_ids(index)
            unscoped = index.search("E11000 duplicate key")
            scoped = index.search("E11000 duplicate key", path_prefix="docs")
            self.assertEqual(
                [(r.source_file, r.chunk_id) for r in scoped],
                [(r.source_file, r.chunk_id) for r in unscoped],
            )
            calls = index.collection.query_calls
            self.assertEqual(calls[-1]["where"], calls[-2]["where"])
            self.assertNotIn("source_file", str(calls[-1]["where"]))

    def test_where_shapes(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._wiki_index(
                Path(tmp), {"a/x.md": AUTH_NOTE, "b/y.md": MONGO_NOTE}
            )
            index.search("login", include_inactive=True)
            self.assertIsNone(index.collection.query_calls[-1]["where"])
            index.search("login")
            self.assertEqual(
                index.collection.query_calls[-1]["where"],
                {"note_status": {"$nin": ["deprecated", "superseded"]}},
            )
            index.search("login", include_inactive=True, path_prefix="a")
            self.assertEqual(
                index.collection.query_calls[-1]["where"],
                {"source_file": {"$in": ["a/x.md"]}},
            )
            index.search("login", path_prefix="a")
            self.assertEqual(
                index.collection.query_calls[-1]["where"],
                {
                    "$and": [
                        {"source_file": {"$in": ["a/x.md"]}},
                        {"note_status": {"$nin": ["deprecated", "superseded"]}},
                    ]
                },
            )

    def test_scoped_search_resolves_scope_without_parsing_the_manifest(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._wiki_index(
                Path(tmp), {"a/x.md": AUTH_NOTE, "b/y.md": MONGO_NOTE}
            )
            index.collection.dense_ids = []
            real = index.store.read_manifest
            calls = []
            index.store.read_manifest = lambda: calls.append(1) or real()
            sources = {r.source_file for r in index.search("E11000 duplicate key", path_prefix="b")}
            self.assertEqual(sources, {"b/y.md"})
            self.assertEqual(index.search("duplicate key", path_prefix="nowhere"), [])
            self.assertEqual(calls, [])

    def test_lexical_only_hit_outside_scope_is_not_admitted(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._wiki_index(
                Path(tmp), {"a/x.md": AUTH_NOTE, "b/y.md": MONGO_NOTE}
            )
            index.collection.dense_ids = []
            outside = next(
                doc_id for doc_id, record in index.collection.records.items()
                if record["metadata"]["source_file"] == "b/y.md"
            )
            index._lexical_search = lambda *args, **kwargs: [
                (outside, 1.0, {"E11000", "duplicate"})
            ]
            self.assertEqual(index.search("E11000 duplicate", path_prefix="a"), [])

    def test_lexical_scope_and_status_are_filtered_in_the_store(self) -> None:
        with TemporaryDirectory() as tmp:
            index = self._wiki_index(
                Path(tmp),
                {
                    "a/mongo.md": MONGO_NOTE,
                    "b/mongo.md": MONGO_NOTE,
                    "b/old.md": DEPRECATED_NOTE,
                    "c/auth.md": AUTH_NOTE,
                    "c/auth2.md": AUTH_NOTE,
                    "c/auth3.md": AUTH_NOTE,
                    "c/auth4.md": AUTH_NOTE,
                    "c/auth5.md": AUTH_NOTE,
                },
            )
            index.collection.dense_ids = []
            sources = {r.source_file for r in index.search("E11000 duplicate key", path_prefix="b")}
            self.assertEqual(sources, {"b/mongo.md"})


@unittest.skipUnless(importlib.util.find_spec("chromadb"), "chromadb not installed")
class RealChromaWhereTests(unittest.TestCase):
    """Proves the where grammar the service builds against the real engine."""

    def test_in_nin_and_missing_status(self) -> None:
        sys.modules.pop("chromadb", None)
        import chromadb  # noqa: E402

        with TemporaryDirectory() as tmp:
            collection = chromadb.PersistentClient(path=tmp).get_or_create_collection(
                "where_test", metadata={"hnsw:space": "cosine"}
            )
            collection.add(
                ids=["a", "b", "c", "d"],
                embeddings=[[1.0, 0.0]] * 4,
                documents=["a", "b", "c", "d"],
                metadatas=[
                    {"source_file": "x.md", "note_status": ""},
                    {"source_file": "x.md", "note_status": "deprecated"},
                    {"source_file": "y.md", "note_status": "active"},
                    {"source_file": "x.md", "other": 1},  # no note_status key
                ],
            )

            def ids(where):
                res = collection.query(query_embeddings=[[1.0, 0.0]], n_results=10, where=where)
                return sorted(res["ids"][0])

            nin = {"note_status": {"$nin": ["deprecated", "superseded"]}}
            scope = {"source_file": {"$in": ["x.md"]}}
            self.assertEqual(ids(nin), ["a", "c", "d"])
            self.assertEqual(ids(scope), ["a", "b", "d"])
            self.assertEqual(ids({"$and": [scope, nin]}), ["a", "d"])


if __name__ == "__main__":
    unittest.main()
