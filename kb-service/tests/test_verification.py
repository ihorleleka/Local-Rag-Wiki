"""Verification block parsing and frontmatter rewrite."""

from __future__ import annotations

import datetime
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

import frontmatter  # noqa: E402

from kb_service.graph import build_graph  # noqa: E402
from kb_service.verification import (  # noqa: E402
    QUEUE_REASONS,
    VERIFICATION_BY,
    VERIFICATION_RESULTS,
    Verification,
    build_verification_queue,
    parse_verification,
    render_frontmatter_update,
)

BLOCK = {
    "commit": "abc",
    "date": "2026-12-17",
    "by": "agent",
    "result": "confirmed",
    "scope": "s",
}


def _block(**overrides):
    return {"verification": {**BLOCK, **overrides}}


class ParseVerificationTests(unittest.TestCase):
    def test_constants(self):
        self.assertEqual(VERIFICATION_RESULTS, ("confirmed", "uncertain"))
        self.assertEqual(VERIFICATION_BY, ("agent", "human"))
        self.assertEqual(
            QUEUE_REASONS,
            (
                "evidence_changed",
                "dependency_changed",
                "uncertain",
                "never_verified",
                "stale",
                "baseline_unavailable",
            ),
        )

    def test_absent_block_is_none(self):
        self.assertEqual(parse_verification({}), (None, []))

    def test_valid_block_parses(self):
        parsed, problems = parse_verification(_block())
        self.assertEqual(parsed, Verification("abc", "2026-12-17", "agent", "confirmed", "s"))
        self.assertEqual(problems, [])

    def test_date_object_accepted(self):
        parsed, problems = parse_verification(_block(date=datetime.date(2026, 12, 17)))
        self.assertEqual(problems, [])
        self.assertEqual(parsed.date, "2026-12-17")

    def test_invalid_values_reported(self):
        cases = [
            {"verification": {**BLOCK, "by": "robot"}},
            {"verification": {**BLOCK, "result": "wrong"}},
            {"verification": {**BLOCK, "date": "yesterday"}},
            {"verification": "text"},
        ]
        for metadata in cases:
            with self.subTest(metadata=metadata):
                parsed, problems = parse_verification(metadata)
                self.assertIsNone(parsed)
                self.assertEqual(len(problems), 1)
                self.assertEqual(problems[0][0], "invalid_verification")
                self.assertTrue(problems[0][1])

    def test_missing_commit_is_valid(self):
        block = {k: v for k, v in BLOCK.items() if k != "commit"}
        parsed, problems = parse_verification({"verification": block})
        self.assertEqual(problems, [])
        self.assertIsNone(parsed.commit)


class RenderFrontmatterTests(unittest.TestCase):
    NEW = {
        "commit": "deadbeef",
        "date": "2026-12-17",
        "by": "agent",
        "result": "confirmed",
        "scope": "checked it",
    }

    def test_rewrite_appends_block_and_sets_last_verified(self):
        note = "---\nid: a\nlast_verified: 2026-01-01\n---\n# Body\n"
        out = render_frontmatter_update(note, self.NEW, "2026-12-17")
        self.assertEqual(
            out,
            "---\nid: a\nlast_verified: 2026-12-17\nverification:\n"
            '  commit: "deadbeef"\n  date: "2026-12-17"\n  by: "agent"\n'
            '  result: "confirmed"\n  scope: "checked it"\n---\n# Body\n',
        )

    def test_rewrite_replaces_existing_block_including_human(self):
        note = (
            "---\nid: a\ntitle: T\nverification:\n  commit: old\n  by: human\n\n"
            "  result: confirmed\nstatus: active\n---\nbody\n"
        )
        out = render_frontmatter_update(note, self.NEW, None)
        self.assertEqual(out.count("verification:"), 1)
        self.assertTrue(out.startswith("---\nid: a\ntitle: T\nstatus: active\n"))
        meta = frontmatter.loads(out).metadata
        self.assertEqual(meta["verification"]["by"], "agent")
        self.assertEqual(list(meta)[:3], ["id", "title", "status"])
        self.assertTrue(out.endswith("---\nbody\n"))

    def test_rewrite_keeps_crlf(self):
        note = "---\r\nid: a\r\n# comment\r\nlast_verified: 2026-01-01\r\nverification:\r\n  by: human\r\ntags: [x]\r\n---\r\n# Body\r\n\r\ntext\r\n"
        out = render_frontmatter_update(note, self.NEW, "2026-12-17")
        self.assertNotIn("\n", out.replace("\r\n", ""))
        self.assertIn("# comment\r\n", out)
        self.assertIn("tags: [x]\r\n", out)
        self.assertTrue(out.endswith("---\r\n# Body\r\n\r\ntext\r\n"))
        self.assertEqual(frontmatter.loads(out).metadata["verification"]["by"], "agent")

    def test_rewrite_without_last_verified_leaves_it(self):
        note = "---\nid: a\nlast_verified: 2026-01-01\n---\nb\n"
        out = render_frontmatter_update(note, self.NEW, None)
        self.assertIn("last_verified: 2026-01-01\n", out)

    def test_rewrite_adds_last_verified_when_absent(self):
        note = "---\nid: a\n---\nb\n"
        out = render_frontmatter_update(note, self.NEW, "2026-12-17")
        self.assertIn("last_verified: 2026-12-17\n", out)
        self.assertEqual(frontmatter.loads(out).metadata["id"], "a")

    def test_omits_commit_when_none(self):
        new = {k: v for k, v in self.NEW.items() if k != "commit"}
        out = render_frontmatter_update("---\nid: a\n---\nb\n", new, None)
        self.assertNotIn("commit", out)
        self.assertEqual(frontmatter.loads(out).metadata["verification"]["scope"], "checked it")

    def test_scope_with_colon_and_quotes_round_trips(self):
        scope = 'He said: "x" # y'
        out = render_frontmatter_update("---\nid: a\n---\nb\n", {**self.NEW, "scope": scope}, None)
        self.assertEqual(frontmatter.loads(out).metadata["verification"]["scope"], scope)

    def test_scope_with_unicode_line_separators_round_trips(self):
        scope = "a b c\u0085d café"
        out = render_frontmatter_update("---\nid: a\n---\nb\n", {**self.NEW, "scope": scope}, None)
        for separator in (" ", " ", "\u0085"):
            self.assertNotIn(separator, out)
        self.assertEqual(frontmatter.loads(out).metadata["verification"]["scope"], scope)
        self.assertEqual(len(out.splitlines()), len("---\nid: a\n---\nb\n".splitlines()) + 6)

    def test_bom_preserved(self):
        out = render_frontmatter_update("\ufeff---\nid: a\n---\nb\n", self.NEW, None)
        self.assertTrue(out.startswith("\ufeff---\n"))
        self.assertIn("verification:", out)

    def test_fences_python_frontmatter_accepts_are_rewritten_and_kept(self):
        for open_fence, close_fence in (("--- ", "---"), ("---", "--- \t"), ("----", "----"), ("-----  ", "---")):
            for nl in ("\n", "\r\n"):
                with self.subTest(open=open_fence, close=close_fence, nl=repr(nl)):
                    note = nl.join([open_fence, "id: a", close_fence, "# Body", ""])
                    out = render_frontmatter_update(note, self.NEW, "2026-12-17")
                    self.assertTrue(out.startswith(open_fence + nl))
                    self.assertIn(nl + close_fence + nl + "# Body" + nl, out)
                    loaded = frontmatter.loads(out)
                    self.assertEqual(loaded.metadata["verification"]["commit"], "deadbeef")
                    self.assertEqual(loaded.metadata["id"], "a")
                    self.assertEqual(loaded.content, "# Body")

    def test_non_frontmatter_python_frontmatter_ignores_still_raises(self):
        for note in ("--\nid: a\n--\nb\n", " ---\nid: a\n---\nb\n", "---x\nid: a\n---\nb\n", "---\nid: a\n--\nb\n"):
            with self.subTest(note=note):
                with self.assertRaises(ValueError) as ctx:
                    render_frontmatter_update(note, self.NEW, None)
                self.assertEqual(str(ctx.exception), "no_frontmatter")

    def test_rewrite_rejects_note_without_frontmatter(self):
        for note in ("# Just body\n", "---\nid: a\nno closing\n", ""):
            with self.subTest(note=note):
                with self.assertRaises(ValueError) as ctx:
                    render_frontmatter_update(note, self.NEW, None)
                self.assertEqual(str(ctx.exception), "no_frontmatter")

TODAY = datetime.date(2026, 12, 17)
KINDS = frozenset({"rule", "decision"})


def _state(*reasons, changed=()):
    return {
        "has_block": True,
        "valid": True,
        "reasons": [r for r in QUEUE_REASONS if r in reasons],
        "changed_anchors": list(changed),
    }


def _note(frontmatter_=None, state=None):
    fm = {"last_verified": "2026-12-01", **(frontmatter_ or {})}
    return {"frontmatter": fm, "verification_state": state or {"has_block": False, "reasons": []}}


def _queue(notes, graph=None):
    graph = graph if graph is not None else build_graph({p: n["frontmatter"] for p, n in notes.items()})
    return build_verification_queue(
        notes, graph, today=TODAY, staleness_days=90, staleness_kinds=KINDS
    )


def _by_path(result):
    return {entry["path"]: entry for entry in result["queue"]}


class VerificationQueueTests(unittest.TestCase):
    def test_queue_reasons_pure(self):
        notes = {
            "changed.md": _note(state=_state("evidence_changed", changed=["src/a.py"])),
            "unsure.md": _note(state=_state("uncertain")),
            "nobaseline.md": _note(state=_state("baseline_unavailable")),
            "never.md": _note({"status": "active", "last_verified": None}),
            "pending.md": _note({"status": "Pending", "last_verified": None}),
            "old_decision.md": _note({"kind": "Decision", "last_verified": "2026-01-01"}),
            "old_reference.md": _note({"kind": "reference", "last_verified": "2026-01-01"}),
            "deprecated.md": _note({"status": "deprecated", "last_verified": None}),
            "fine.md": _note(),
            "bare.md": {"frontmatter": {"last_verified": None}},
        }
        entries = _by_path(_queue(notes))
        self.assertEqual(entries["changed.md"]["reasons"], ["evidence_changed"])
        self.assertEqual(entries["changed.md"]["changed_anchors"], ["src/a.py"])
        self.assertEqual(entries["unsure.md"]["reasons"], ["uncertain"])
        self.assertEqual(entries["nobaseline.md"]["reasons"], ["baseline_unavailable"])
        self.assertEqual(entries["never.md"]["reasons"], ["never_verified"])
        self.assertEqual(entries["old_decision.md"]["reasons"], ["stale"])
        self.assertEqual(entries["old_decision.md"]["kind"], "decision")
        self.assertEqual(entries["bare.md"]["reasons"], ["never_verified"])
        self.assertNotIn("pending.md", entries)
        self.assertNotIn("deprecated.md", entries)
        self.assertNotIn("old_reference.md", entries)
        self.assertNotIn("fine.md", entries)
        self.assertEqual([e["path"] for e in _queue(notes)["queue"]], sorted(entries))

    def test_reasons_follow_canonical_order(self):
        notes = {"a.md": _note({"last_verified": None}, _state("uncertain", "baseline_unavailable"))}
        self.assertEqual(
            _queue(notes)["queue"][0]["reasons"],
            ["uncertain", "never_verified", "baseline_unavailable"],
        )

    def test_dependency_changed_one_hop(self):
        notes = {
            "a.md": _note({"relations": [{"depends_on": "b.md"}]}),
            "b.md": _note(state=_state("evidence_changed")),
            "c.md": _note({"relations": [{"depends_on": "a.md"}]}),
        }
        entries = _by_path(_queue(notes))
        self.assertEqual(entries["a.md"]["reasons"], ["dependency_changed"])
        self.assertEqual(entries["a.md"]["via"], ["b.md"])
        self.assertNotIn("c.md", entries)
        self.assertEqual(entries["b.md"]["via"], [])

    def test_dependency_via_entity(self):
        notes = {
            "a.md": _note({"relations": [{"implements": "billing"}]}),
            "b.md": _note({"applies_to": ["billing"]}, _state("evidence_changed")),
        }
        entries = _by_path(_queue(notes))
        self.assertEqual(entries["a.md"]["reasons"], ["dependency_changed"])
        self.assertEqual(entries["a.md"]["via"], ["b.md"])

    def test_entity_dependency_excludes_self(self):
        notes = {
            "a.md": _note(
                {"relations": [{"depends_on": "billing"}], "applies_to": ["billing"]},
                _state("evidence_changed"),
            )
        }
        entry = _queue(notes)["queue"][0]
        self.assertEqual(entry["reasons"], ["evidence_changed"])
        self.assertEqual(entry["via"], [])

    def test_owns_affects_supersedes_do_not_propagate(self):
        for relation in ("owns", "affects", "supersedes"):
            with self.subTest(relation=relation):
                notes = {
                    "a.md": _note({"relations": [{relation: "b.md"}]}),
                    "b.md": _note(state=_state("evidence_changed")),
                }
                self.assertEqual([e["path"] for e in _queue(notes)["queue"]], ["b.md"])

    def test_counts_match_entries(self):
        notes = {
            "a.md": _note({"relations": [{"depends_on": "b.md"}]}),
            "b.md": _note({"last_verified": None}, _state("evidence_changed", "uncertain")),
            "c.md": _note({"last_verified": None}),
        }
        result = _queue(notes)
        expected = {}
        for entry in result["queue"]:
            for reason in entry["reasons"]:
                expected[reason] = expected.get(reason, 0) + 1
        self.assertEqual(result["counts"], expected)
        self.assertEqual(
            result["counts"],
            {"evidence_changed": 1, "dependency_changed": 1, "uncertain": 1, "never_verified": 2},
        )

    def test_entry_carries_verification_block(self):
        block = {"commit": "abc", "by": "agent", "result": "uncertain", "scope": "s"}
        notes = {"a.md": _note({"verification": block}, _state("uncertain"))}
        self.assertEqual(_queue(notes)["queue"][0]["verification"], block)
        self.assertIsNone(_queue({"b.md": _note({"last_verified": None})})["queue"][0]["verification"])


if __name__ == "__main__":
    unittest.main()
