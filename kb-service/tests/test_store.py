"""SQLite index store."""

from __future__ import annotations

import sys
import tempfile
import threading
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from kb_service.store import STORE_VERSION, IndexStore, _quote, json_default  # noqa: E402


class StoreTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.store = IndexStore(Path(self._tmp.name) / "index.db")
        self.addCleanup(self.store.close)
        write = self.store.write_manifest

        def write_with_notes(manifest, lexical_updates=None):
            # Every note with keyword rows has a manifest row in the service.
            files = dict(manifest.get("files", {}))
            for path in lexical_updates or {}:
                files.setdefault(path, {})
            write({**manifest, "files": files}, lexical_updates)

        self.store.write_manifest = write_with_notes

    def test_empty_store_reads_empty_manifest(self):
        empty = self.store.read_manifest()
        self.assertEqual((empty["files"], empty["updated_utc"]), ({}, None))
        self.assertEqual(self.store.lexical_doc_count(), 0)
        self.assertIsNone(self.store.store_version())

    def test_write_then_read_round_trips_records_and_revision_ignores_updated_utc(self):
        files = {"a.md": {"hash": "1", "records": ["r1"], "day": date(2026, 1, 2)}}
        self.store.write_manifest({"files": files})
        got = self.store.read_manifest()
        self.assertEqual(got["files"]["a.md"]["records"], ["r1"])
        self.assertEqual(got["files"]["a.md"]["day"], "2026-01-02")
        self.assertIsNotNone(got["updated_utc"])
        first = self.store.revision()
        self.store.write_manifest({"files": files})
        self.assertEqual(self.store.revision(), first)
        self.store.write_manifest({"files": {"a.md": {"hash": "2"}}})
        self.assertNotEqual(self.store.revision(), first)

    def _seed(self):
        self.store.write_manifest(
            {"files": {}},
            {
                "a.md": [
                    ("a1", "alpha rare_term filler", "active"),
                    ("a2", "alpha filler beta", "deprecated"),
                ],
                "b.md": [("b1", "alpha beta filler", "active")],
                "c.md": [("c1", "gamma filler", "active"), ("c2", "delta filler", ""),
                       ("c3", "epsilon filler", ""), ("c4", "zeta filler", ""),
                       ("c5", "eta filler", "")],
                "d.md": [("d1", "theta filler", "active")],
                "e.md": [("e1", "iota filler", "active")],
            },
        )

    def test_lexical_rows_replace_per_source_file(self):
        self._seed()
        self.store.write_manifest({"files": {}}, {"a.md": []})
        ids = {r[0] for r in self.store.lexical_search(["alpha", "gamma"], 10, None, set())}
        self.assertEqual(ids, {"b1", "c1"})

    def test_lexical_search_scores_normalized_and_matched_terms(self):
        self._seed()
        hits = self.store.lexical_search(["alpha", "beta", "rare_term"], 10, None, set())
        self.assertEqual(hits[0][1], 1.0)
        scores = [h[1] for h in hits]
        self.assertEqual(scores, sorted(scores, reverse=True))
        for _, _, matched in hits:
            self.assertTrue(matched <= {"alpha", "beta", "rare_term"})
        self.assertIn("rare_term", dict((h[0], h[2]) for h in hits)["a1"])

    def test_lexical_search_filters_scope_and_status(self):
        self._seed()
        scoped = self.store.lexical_search(["alpha"], 10, ["a.md"], set())
        self.assertEqual({r[0] for r in scoped}, {"a1", "a2"})
        active = self.store.lexical_search(["alpha"], 10, None, {"deprecated"})
        self.assertEqual({r[0] for r in active}, {"a1", "b1"})
        self.assertEqual(self.store.lexical_search(["alpha"], 10, [], set()), [])

    def test_common_and_unknown_terms_are_dropped(self):
        self._seed()
        # "filler" is in all 5 notes (>50%); "zzz" is in none.
        self.assertEqual(self.store.lexical_search(["filler", "zzz"], 10, None, set()), [])
        hits = self.store.lexical_search(["filler", "zzz", "gamma"], 10, None, set())
        self.assertEqual([h[0] for h in hits], ["c1"])
        self.assertEqual(hits[0][2], {"gamma"})

    def test_one_note_wiki_keeps_terms_shared_by_packet_and_chunk(self):
        self.store.write_manifest(
            {"files": {}},
            {"a.md": [("p1", "kubectl apply KB_DEPLOY_TOKEN", "active"),
                      ("c1", "kubectl get pods", "active")]},
        )
        hits = self.store.lexical_search(["kubectl", "KB_DEPLOY_TOKEN"], 10, None, set())
        self.assertEqual({h[0] for h in hits}, {"p1", "c1"})
        self.assertEqual(dict((h[0], h[2]) for h in hits)["p1"], {"kubectl", "KB_DEPLOY_TOKEN"})

    def test_term_in_every_note_is_dropped_even_with_few_records(self):
        self.store.write_manifest(
            {"files": {}},
            {"a.md": [("a1", "shared alpha", "active")],
             "b.md": [("b1", "shared beta", "active")]},
        )
        self.assertEqual(self.store.lexical_search(["shared"], 10, None, set()), [])
        hits = self.store.lexical_search(["shared", "alpha"], 10, None, set())
        self.assertEqual([h[0] for h in hits], ["a1"])

    def test_term_in_many_chunks_of_one_note_is_kept(self):
        rows = {"a.md": [(f"a{i}", f"hotword filler{i}", "active") for i in range(6)]}
        for name in "bcd":
            rows[f"{name}.md"] = [(f"{name}1", f"other{name}", "active")]
        self.store.write_manifest({"files": {}}, rows)
        hits = self.store.lexical_search(["hotword"], 10, None, set())
        self.assertEqual({h[0] for h in hits}, {f"a{i}" for i in range(6)})

    def test_note_records_reads_only_the_named_notes(self):
        self.store.write_manifest({"files": {"a.md": {"h": 1}, "b.md": {"h": 2}}})
        self.assertEqual(self.store.note_records({"b.md", "gone.md"}), {"b.md": {"h": 2}})
        self.assertEqual(self.store.note_records(set()), {})

    def test_unfinished_paths_last_until_the_next_manifest_write(self):
        self.assertEqual(self.store.unfinished_paths(), set())
        self.store.write_manifest({"files": {"a.md": {"h": 1}}})
        revision = self.store.revision()
        self.store.mark_unfinished({"a.md", "new.md"})
        self.assertEqual(self.store.unfinished_paths(), {"a.md", "new.md"})
        self.assertEqual(self.store.revision(), revision)
        self.store.write_manifest({"files": {"a.md": {"h": 1}}})
        self.assertEqual(self.store.unfinished_paths(), set())

    def test_note_paths_lists_manifest_paths_only(self):
        self.assertEqual(self.store.note_paths(), [])
        self.store.write_manifest({"files": {"b.md": {"h": 1}, "a.md": {"h": 2}}})
        self.assertEqual(sorted(self.store.note_paths()), ["a.md", "b.md"])

    def test_large_source_file_filter_does_not_hit_the_parameter_limit(self):
        self._seed()
        files = [f"gen/{i}.md" for i in range(40000)] + ["a.md"]
        hits = self.store.lexical_search(["alpha"], 10, files, set())
        self.assertEqual({h[0] for h in hits}, {"a1", "a2"})

    def test_write_manifest_upserts_and_removes_rows(self):
        self.store.write_manifest({"files": {"a.md": {"h": 1}, "b.md": {"h": 1}}})
        self.store.write_manifest({"files": {"b.md": {"h": 2}, "c.md": {"h": 1}}})
        self.assertEqual(
            self.store.read_manifest()["files"],
            {"b.md": {"h": 2}, "c.md": {"h": 1}},
        )

    def test_fts_syntax_in_terms_does_not_raise(self):
        words = ["near", "and", "or", "not", "x-y", "a.b", "gamma"]
        self.store.write_manifest(
            {"files": {}},
            {"s.md": [(f"s{i}", w, "active") for i, w in enumerate(words)]
             + [(f"t{i}", f"pad{i}", "active") for i in range(10)]},
        )
        for term in ["near", "and", "or", "not", "x-y", "a.b", '"', "*", "(", "a:b", "-x", 'x"y']:
            hits = self.store.lexical_search([term, "gamma"], 10, None, set())
            self.assertIn("s6", {h[0] for h in hits})
        self.assertEqual(
            [h[0] for h in self.store.lexical_search(["near"], 10, None, set())], ["s0"]
        )
        self.assertEqual(_quote('a"b'), '"a""b"')

    def test_single_row_corpus_is_searchable(self):
        self.store.write_manifest({"files": {}}, {"a.md": [("a1", "solo term", "active")]})
        hits = self.store.lexical_search(["solo"], 10, None, set())
        self.assertEqual([h[0] for h in hits], ["a1"])

    def test_exited_thread_connections_are_closed(self):
        self.store.write_manifest({"files": {}})
        for _ in range(5):
            t = threading.Thread(target=self.store.read_manifest)
            t.start()
            t.join()
        self.store.read_manifest()
        self.assertLessEqual(len(self.store._connections), 2)

    def test_reader_sees_old_or_new_during_write(self):
        map_a = {"x.md": {"hash": "a"}}
        map_b = {"x.md": {"hash": "b"}, "y.md": {"hash": "b"}}
        gen = {"a": (map_a, "gen_a"), "b": (map_b, "gen_b")}
        self.store.write_manifest({"files": map_a}, {"x.md": [("ra", "gen_a", "active")]})
        rev_a = self.store.read_manifest()["revision"]
        self.store.write_manifest({"files": map_b}, {"x.md": [("rb", "gen_b", "active")]})
        rev_b = self.store.read_manifest()["revision"]
        self.assertNotEqual(rev_a, rev_b)
        valid = {(rev_a, "ra"): map_a, (rev_b, "rb"): map_b}
        stop = threading.Event()
        bad: list = []
        seen: set = set()

        def reader():
            while not stop.is_set():
                with self.store.snapshot():
                    manifest = self.store.read_manifest()
                    hits = self.store.lexical_search(["gen_a", "gen_b"], 10, None, set())
                ids = tuple(h[0] for h in hits)
                key = (manifest["revision"], ids[0] if len(ids) == 1 else None)
                if valid.get(key) != manifest["files"]:
                    bad.append((manifest["files"], manifest["revision"], ids))
                seen.add(key)

        thread = threading.Thread(target=reader)
        thread.start()
        try:
            for i in range(150):
                use_b = i % 2 == 0
                self.store.write_manifest(
                    {"files": map_b if use_b else map_a},
                    {"x.md": [("rb", "gen_b", "active")] if use_b else [("ra", "gen_a", "active")]},
                )
        finally:
            stop.set()
            thread.join()
        self.assertEqual(bad, [])
        self.assertGreaterEqual(len(seen), 1)

    def test_reset_clears_everything_and_sets_store_version(self):
        self._seed()
        self.store.write_manifest({"files": {"a.md": {"hash": "1"}}})
        self.store.reset()
        got = self.store.read_manifest()
        self.assertEqual((got["files"], got["updated_utc"]), ({}, None))
        self.assertEqual(self.store.lexical_doc_count(), 0)
        self.assertEqual(self.store.store_version(), STORE_VERSION)

    def test_json_default(self):
        self.assertEqual(json_default(date(2026, 1, 2)), "2026-01-02")
        self.assertEqual(json_default(object).startswith("<class"), True)


if __name__ == "__main__":
    unittest.main()
