"""Relation parsing and note graph building."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from kb_service.graph import (  # noqa: E402
    RELATION_TYPES,
    RELATIONS_CAP,
    Relation,
    build_graph,
    entity_values,
    parse_relations,
    relations_for,
    resolve_target,
)


class ParseRelationsTests(unittest.TestCase):
    def test_types_and_cap(self):
        self.assertEqual(
            RELATION_TYPES, ("depends_on", "implements", "owns", "supersedes", "affects")
        )
        self.assertEqual(RELATIONS_CAP, 12)

    def test_missing_or_empty_is_clean(self):
        self.assertEqual(parse_relations({}), ([], []))
        self.assertEqual(parse_relations({"relations": None}), ([], []))
        self.assertEqual(parse_relations({"relations": []}), ([], []))

    def test_parses_single_key_maps_in_order_and_dedupes(self):
        relations, problems = parse_relations(
            {"relations": [{"depends_on": "a.md"}, {"owns": "sso"}, {"depends_on": "a.md"}]}
        )
        self.assertEqual(relations, [Relation("depends_on", "a.md"), Relation("owns", "sso")])
        self.assertEqual(problems, [])

    def test_targets_are_trimmed(self):
        relations, problems = parse_relations({"relations": [{"owns": "  sso  "}]})
        self.assertEqual(relations, [Relation("owns", "sso")])
        self.assertEqual(problems, [])

    def test_malformed_shapes_are_problems_not_errors(self):
        shapes = [
            "sso",
            {"owns": "sso"},
            [{"owns": None}],
            [{"owns": 3}],
            [{"owns": "a", "affects": "b"}],
            ["owns sso"],
            [{"owns": "   "}],
        ]
        for shape in shapes:
            with self.subTest(shape=shape):
                relations, problems = parse_relations({"relations": shape})
                self.assertEqual(relations, [])
                self.assertTrue(problems)
                self.assertTrue(all(code == "malformed_relations" for code, _ in problems))

    def test_good_entries_survive_bad_neighbours(self):
        relations, problems = parse_relations(
            {"relations": [{"owns": None}, {"affects": "x.md"}, "junk"]}
        )
        self.assertEqual(relations, [Relation("affects", "x.md")])
        self.assertEqual(len(problems), 2)

    def test_unknown_type_is_reported(self):
        relations, problems = parse_relations({"relations": [{"relies_on": "a.md"}]})
        self.assertEqual(relations, [])
        self.assertEqual(len(problems), 1)
        code, message = problems[0]
        self.assertEqual(code, "unknown_relation_type")
        self.assertIn("relies_on", message)

    def test_problem_message_names_the_entry(self):
        _, problems = parse_relations({"relations": [{"owns": None}]})
        self.assertIn("owns", problems[0][1])


class EntityValuesTests(unittest.TestCase):
    def test_trimmed_non_empty_strings_only(self):
        self.assertEqual(
            entity_values({"applies_to": [" sso ", "", "  ", 4, None, "billing"]}),
            ["sso", "billing"],
        )

    def test_scalar_or_missing(self):
        self.assertEqual(entity_values({"applies_to": "sso"}), ["sso"])
        self.assertEqual(entity_values({}), [])
        self.assertEqual(entity_values({"applies_to": None}), [])


class ResolveTargetTests(unittest.TestCase):
    def test_resolution_order(self):
        notes = {"Membership/SSO Flow Rules.md", "sso.md"}
        entities = {"sso"}
        self.assertEqual(
            resolve_target("Membership/SSO Flow Rules", notes, entities),
            ("note", "Membership/SSO Flow Rules.md"),
        )
        self.assertEqual(resolve_target("sso", notes, entities), ("note", "sso.md"))
        self.assertEqual(
            resolve_target("sso.md", notes, entities), ("note", "sso.md")
        )
        self.assertEqual(
            resolve_target("membership", notes, {"membership"}), ("entity", "membership")
        )
        self.assertEqual(resolve_target(" membership ", notes, {"membership"}), ("entity", "membership"))
        self.assertIsNone(resolve_target("nope", notes, entities))


class BuildGraphTests(unittest.TestCase):
    def setUp(self):
        self.notes = {
            "Membership/SSO Flow Rules.md": {
                "kind": "rule",
                "status": "active",
                "applies_to": ["sso"],
                "relations": [
                    {"depends_on": "policy.md"},
                    {"owns": "sso"},
                    {"affects": "ghost.md"},
                    {"implements": "Membership/SSO Flow Rules"},
                ],
            },
            "policy.md": {"kind": "policy", "status": None, "applies_to": "billing"},
            "zeta.md": {"relations": [{"supersedes": "Membership/SSO Flow Rules.md"}]},
        }
        self.graph = build_graph(self.notes)

    def test_nodes_sorted_with_kind_and_status(self):
        self.assertEqual(
            self.graph["nodes"],
            [
                {"id": "Membership/SSO Flow Rules.md", "type": "note", "kind": "rule", "status": "active"},
                {"id": "billing", "type": "entity"},
                {"id": "policy.md", "type": "note", "kind": "policy", "status": None},
                {"id": "sso", "type": "entity"},
                {"id": "zeta.md", "type": "note", "kind": None, "status": None},
            ],
        )

    def test_edges_in_note_order_then_declaration_order(self):
        self.assertEqual(
            self.graph["edges"],
            [
                {"source": "Membership/SSO Flow Rules.md", "type": "depends_on", "target": "policy.md", "target_type": "note"},
                {"source": "Membership/SSO Flow Rules.md", "type": "owns", "target": "sso", "target_type": "entity"},
                {"source": "Membership/SSO Flow Rules.md", "type": "applies_to", "target": "sso", "target_type": "entity"},
                {"source": "policy.md", "type": "applies_to", "target": "billing", "target_type": "entity"},
                {"source": "zeta.md", "type": "supersedes", "target": "Membership/SSO Flow Rules.md", "target_type": "note"},
            ],
        )

    def test_dangling_and_counts(self):
        self.assertEqual(
            self.graph["dangling"],
            [{"source": "Membership/SSO Flow Rules.md", "type": "affects", "target": "ghost.md"}],
        )
        self.assertEqual(self.graph["counts"], {"notes": 3, "entities": 2, "relations": 3})

    def test_odd_frontmatter_does_not_raise(self):
        graph = build_graph({"a.md": {"relations": "sso", "kind": 3, "status": ["x"]}})
        self.assertEqual(graph["edges"], [])
        self.assertEqual(graph["nodes"], [{"id": "a.md", "type": "note", "kind": None, "status": None}])


class DuplicateEdgeTests(unittest.TestCase):
    def test_same_resolved_target_collapses_to_one_edge(self):
        graph = build_graph(
            {
                "a.md": {"relations": [{"depends_on": "b"}, {"depends_on": "b.md"}]},
                "b.md": {},
            }
        )
        self.assertEqual(
            graph["edges"],
            [{"source": "a.md", "type": "depends_on", "target": "b.md", "target_type": "note"}],
        )
        self.assertEqual(graph["counts"]["relations"], 1)


class RelationsForTests(unittest.TestCase):
    def test_in_is_capped_and_shaped(self):
        notes = {"hub.md": {}}
        for i in range(15):
            notes[f"n{i:02d}.md"] = {"relations": [{"depends_on": "hub.md"}]}
        graph = build_graph(notes)
        result = relations_for(graph, "hub.md")
        self.assertEqual(result["out"], [])
        self.assertEqual(len(result["in"]), RELATIONS_CAP)
        self.assertEqual(result["in"][0], {"type": "depends_on", "source": "n00.md"})

    def test_out_is_capped_and_includes_applies_to(self):
        notes = {
            "src.md": {
                "applies_to": ["area"],
                "relations": [{"owns": f"e{i:02d}"} for i in range(15)],
            },
            "other.md": {"applies_to": [f"e{i:02d}" for i in range(15)]},
        }
        graph = build_graph(notes)
        out = relations_for(graph, "src.md")["out"]
        self.assertEqual(len(out), RELATIONS_CAP)
        self.assertEqual(out[0], {"type": "owns", "target": "e00", "target_type": "entity"})

    def test_applies_to_edges_are_not_inbound_and_dangling_omitted(self):
        notes = {
            "a.md": {"applies_to": ["x"], "relations": [{"owns": "missing"}]},
            "b.md": {"relations": [{"affects": "a.md"}]},
        }
        graph = build_graph(notes)
        self.assertEqual(
            relations_for(graph, "a.md"),
            {
                "out": [{"type": "applies_to", "target": "x", "target_type": "entity"}],
                "in": [{"type": "affects", "source": "b.md"}],
            },
        )

    def test_unknown_path(self):
        graph = build_graph({"a.md": {}})
        self.assertEqual(relations_for(graph, "nope.md"), {"out": [], "in": []})


if __name__ == "__main__":
    unittest.main()
