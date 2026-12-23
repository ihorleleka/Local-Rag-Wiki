"""Verification block parsing and frontmatter rewrite."""

from __future__ import annotations

import datetime
import itertools
import re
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


# Frontmatter shapes. ⟦...⟧ is the old verification text, which must go; ⟨...⟩ is the
# old last_verified value, which must be replaced; every other byte must survive.
BLOCK_SHAPES = {
    "plain": "id: a\n",
    "empty": "",
    "comments only": "# nothing here yet\n",
    "inline comments": "id: a  # the id\nlast_verified: ⟨2026-01-01⟩   # by hand\ntags: [x, 'y']\n",
    "quoted date": 'last_verified : ⟨"2026-01-01"⟩ # c\n"id": a\n',
    "quoted date key": "'last_verified': ⟨2026-01-01⟩\nid: a\n",
    "empty date": "last_verified:⟨⟩ # todo\nid: a\n",
    "repeated date": "last_verified: ⟨2025-01-01⟩\nid: a\nlast_verified: ⟨2026-01-01⟩\n",
    "old block": "id: a\n⟦verification:\n  commit: old\n\n  by: human\n⟧\n# about status\nstatus: active\n",
    "column-0 comment in block": (
        "id: a\n⟦verification:\n  by: human\n⟧# checked after 0.6\n⟦  result: confirmed\n⟧status: active\n"
    ),
    "indented comment in block": "⟦verification:\n  # who\n  by: human\n  # end\n⟧status: active\n",
    "comment after block": "id: a\n⟦verification:\n  by: human\n⟧# the end\n\n",
    "double-quoted key": 'id: a\n⟦"verification":\n  by: human\n⟧status: active\n',
    "single-quoted key": "⟦'verification':\n  by: human\n⟧status: active\n",
    "space before colon": "id: a\n⟦verification :\n  by: human\n⟧status: active\n",
    "explicit key": "id: a\n⟦? verification\n: by: human\n⟧status: active\n",
    "one-line block": "⟦verification: {by: human, scope: 'x'} # c\n⟧status: active\n",
    "multi-line flow block": "⟦verification: {by: human,\n  scope: x\n}\n⟧status: active\n",
    "sequence at column 0": "⟦verification:\n- a\n- b\n⟧status: active\n",
    "scalar block": "⟦verification: |\n  by: human\n\n  x\n⟧status: active\n",
    "repeated block": "⟦verification:\n  by: human\n⟧id: a\n⟦verification: old\n⟧",
    "keys inside text": "note: |\n  verification: text\n  last_verified: text\nlast_verified: ⟨2026-01-01⟩\n",
    "key text in a quoted value": 'note: "one\n\n  verification: two\n  last_verified: x"\nid: a\n',
    "nested keys": "meta:\n  verification: keep\n  last_verified: 2020-01-01\nid: a\n",
    "similar keys": "verification_note: x\nverification:note: y\nlast_verified_by: z\n",
    "anchors": "base: &b {x: 1}\nother: *b\n⟦verification: *b\n⟧tags: &t [x]\nmore: *t\n",
    "merge key": "base: &b {verification: old, k: 1}\n<<: *b\nid: a\n",
    "indented root": "  id: a\n⟦  verification:\n    by: human\n⟧  last_verified: ⟨2026-01-01⟩ # c\n",
    "odd values": "x: .nan\ny: {404: [~, 1.0, 1, yes]}\nwhen: 2026-01-01T10:00:00Z\nz: !!binary aGk=\n",
    "emoji": 'title: "\U0001f680 café"\n\U0001f680: \U0001f469\u200d\U0001f4bb\n⟦verification:\n  scope: \U0001f680\n⟧# \U0001f680\n',
    "unicode separators": 'title: "a\u2028  b\u0085  c"\n# x\u2028⟦verification: {by: human}\u2029⟧last_verified: ⟨2026-01-01⟩\u2028id: a\n',
    "kept trailing newlines": "id: a\nnote: |+\n  text\n\n\n",
    "blank lines": "\nid: a\n\n\nstatus: active\n\n",
}
SCOPES = (
    "checked it",
    "\U0001f680 routes \U0001f469\u200d\U0001f4bb",
    'He said: "x" # y \\ {z}, [\'q\']',
    "a\u2028b\u2029c\u0085d\ufeffe\x7ff\tg caf\u00e9",
)
BODIES = ("# Body\n\ntext\n", "", "last\n---\nverification:\n  by: x\n---\n\u2028\U0001f680 no newline")


def _expected_block(shape: str, verification: dict, last_verified: str | None) -> str:
    front = re.sub("⟦.*?⟧", "", shape, flags=re.S)
    if last_verified is None:
        front = re.sub("[⟨⟩]", "", front)
    else:
        front = front.replace("⟨⟩", f" {last_verified}")
        front = re.sub("⟨.*?⟩", last_verified, front)
    indent = "  " if shape.startswith("  ") else ""
    if last_verified is not None and "⟨" not in shape:
        front += f"{indent}last_verified: {last_verified}\n"
    front += f"{indent}verification:\n"
    for key, value in verification.items():
        escaped = "".join(
            f"\\U{ord(c):08X}" if ord(c) > 0xFFFF
            else f"\\u{ord(c):04x}" if ord(c) > 0x7E
            else {'"': '\\"', "\\": "\\\\", "\t": "\\t"}.get(c, c)
            for c in value
        )
        front += f'{indent}  {key}: "{escaped}"\n'
    return front


class RenderShapesTests(unittest.TestCase):
    """Many frontmatter shapes, line endings and scopes against an exact expected result."""

    DATE = "2026-12-17"
    BASE = {"commit": "deadbeef", "date": DATE, "by": "agent", "result": "confirmed"}

    def _others(self, metadata: dict) -> str:
        return repr([(k, v) for k, v in metadata.items() if k not in ("verification", "last_verified")])

    def _check(self, note: str, expected: str, verification: dict, last_verified: str | None) -> None:
        before = frontmatter.loads(note.lstrip("\ufeff"))
        out = render_frontmatter_update(note, verification, last_verified)
        self.assertEqual(out, expected)
        after = frontmatter.loads(out.lstrip("\ufeff"))
        self.assertEqual(after.metadata["verification"], verification)
        self.assertEqual(self._others(after.metadata), self._others(before.metadata))
        self.assertEqual(after.content, before.content)
        wanted = before.metadata.get("last_verified") if last_verified is None else datetime.date(2026, 12, 17)
        self.assertEqual(after.metadata.get("last_verified"), wanted)
        self.assertEqual(render_frontmatter_update(out, verification, last_verified), out, "repeat call changed it")

    def test_block_shapes_change_only_what_is_meant(self):
        for (name, shape), nl, bom, last_verified in itertools.product(
            BLOCK_SHAPES.items(), ("\n", "\r\n"), ("", "\ufeff"), (None, self.DATE)
        ):
            for scope, body in itertools.product(SCOPES, BODIES):
                with self.subTest(shape=name, nl=nl, bom=bom, last_verified=last_verified, scope=scope, body=body):
                    verification = {**self.BASE, "scope": scope}
                    old = re.sub("[⟦⟧⟨⟩]", "", shape)
                    new = _expected_block(shape, verification, last_verified)
                    note, expected = (
                        bom + f"---\n{front}---\n{body}".replace("\n", nl) for front in (old, new)
                    )
                    self._check(note, expected, verification, last_verified)

    def test_flow_shapes_change_only_what_is_meant(self):
        cases = (
            ("{id: a, status: active}\n", "{NEW, id: a, status: active}\n"),
            ("{}\n", "{NEW, }\n"),
            ("# c\n{ # d\n  id: a,\n  tags: [x, {y: z}],\n}\n", "# c\n{NEW,  # d\n  id: a,\n  tags: [x, {y: z}],\n}\n"),
            (
                '{"id": "\U0001f680", "verification": {"by": "human"}, "last_verified": "2026-01-01"}\n',
                '{"id": "\U0001f680", "verification": BLOCK, "last_verified": 2026-12-17}\n',
            ),
            (
                "{verification: , last_verified: 2026-01-01 , id: a}\n",
                "{verification: BLOCK , last_verified: 2026-12-17 , id: a}\n",
            ),
        )
        verification = {**self.BASE, "scope": "x \U0001f680"}
        block = (
            '{commit: "deadbeef", date: "2026-12-17", by: "agent", result: "confirmed", '
            'scope: "x \\U0001F680"}'
        )
        for (old, new), nl in itertools.product(cases, ("\n", "\r\n")):
            with self.subTest(front=old, nl=nl):
                new = new.replace("NEW", "last_verified: 2026-12-17, verification: BLOCK").replace("BLOCK", block)
                note, expected = (f"---\n{front}---\nbody\n".replace("\n", nl) for front in (old, new))
                self._check(note, expected, verification, self.DATE)

    def test_block_style_date_value_is_replaced(self):
        for value in ("|\n  2026-01-01\n", "\n  2026-01-01\n", "\n  by: me\n  at: 2026-01-01\n", "\n- 2026-01-01\n"):
            with self.subTest(value=value):
                out = render_frontmatter_update(
                    f"---\nid: a\nlast_verified: {value}status: active\n---\nb\n", self.BASE, self.DATE
                )
                metadata = frontmatter.loads(out).metadata
                self.assertEqual(metadata["last_verified"], datetime.date(2026, 12, 17))
                self.assertEqual((metadata["id"], metadata["status"]), ("a", "active"))
                self.assertEqual(out.count("2026-01-01"), 0)

    def test_mixed_line_endings_survive(self):
        note = "---\r\nid: a\nstatus: active\r\n---\nbody\r\n"
        out = render_frontmatter_update(note, self.BASE, None)
        self.assertTrue(out.startswith("---\r\nid: a\nstatus: active\r\nverification:\r\n"), out)
        self.assertTrue(out.endswith("\r\n---\nbody\r\n"), out)

    def test_refuses_when_the_result_would_not_be_what_was_meant(self):
        fronts = {
            "invalid YAML": "title: Foo: bar\n",
            "invalid date": "id: a\nwhen: 2026-13-45\n",
            "key that is not text": "id: a\n404: x\n",
            "plain text": "just text\n",
            "list": "- a\n- b\n",
            "document end": "id: a\n...\n",
            "old block used elsewhere": "verification: &v {by: human}\ncopy: *v\n",
            "byte order mark after the fence": "\ufeffid: a\n",
            "tab indentation": "id:\n\tx: 1\n",
        }
        for name, front in fronts.items():
            for nl in ("\n", "\r\n"):
                with self.subTest(front=name, nl=nl):
                    with self.assertRaises(ValueError) as ctx:
                        render_frontmatter_update(
                            f"---\n{front}---\nb\n".replace("\n", nl), self.BASE, self.DATE
                        )
                    self.assertEqual(str(ctx.exception), "invalid_frontmatter")

    def test_refuses_a_scope_yaml_cannot_hold(self):
        with self.assertRaises(ValueError) as ctx:
            render_frontmatter_update("---\nid: a\n---\nb\n", {**self.BASE, "scope": "\ud800"}, None)
        self.assertEqual(str(ctx.exception), "invalid_frontmatter")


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
