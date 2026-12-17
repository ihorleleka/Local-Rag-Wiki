"""Relation parsing and note graph building. Pure: no kb_service imports."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

RELATION_TYPES: tuple[str, ...] = ("depends_on", "implements", "owns", "supersedes", "affects")
APPLIES_TO = "applies_to"
RELATIONS_CAP = 12


@dataclass(frozen=True)
class Relation:
    type: str
    target: str


def parse_relations(metadata: dict) -> tuple[list[Relation], list[tuple[str, str]]]:
    """Return valid relations (deduplicated, order kept) and (code, message) problems."""
    raw = metadata.get("relations")
    if raw is None or raw == [] or raw == {} or raw == "":
        return [], []
    if not isinstance(raw, list):
        return [], [
            ("malformed_relations", f"relations must be a list of '<type>: <target>' entries, got {_shape(raw)}")
        ]

    relations: list[Relation] = []
    problems: list[tuple[str, str]] = []
    seen: set[Relation] = set()
    for index, entry in enumerate(raw, start=1):
        label = f"relations entry {index}"
        if not isinstance(entry, dict) or len(entry) != 1:
            problems.append(
                (
                    "malformed_relations",
                    f"{label} must be a single '<type>: <target>' pair, got {_describe(entry)}",
                )
            )
            continue
        ((rel_type, target),) = entry.items()
        if rel_type not in RELATION_TYPES:
            problems.append(
                (
                    "unknown_relation_type",
                    f"{label} uses unknown relation type {rel_type!r}; use one of {', '.join(RELATION_TYPES)}",
                )
            )
            continue
        if not isinstance(target, str) or not target.strip():
            problems.append(
                (
                    "malformed_relations",
                    f"{label} ({rel_type}) needs a non-empty text target, got {_describe(target)}",
                )
            )
            continue
        relation = Relation(rel_type, target.strip())
        if relation not in seen:
            seen.add(relation)
            relations.append(relation)
    return relations, problems


def entity_values(metadata: dict) -> list[str]:
    """Trimmed, non-empty applies_to strings (a lone string counts as one value)."""
    raw = metadata.get(APPLIES_TO)
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, list):
        return []
    return [item.strip() for item in raw if isinstance(item, str) and item.strip()]


def resolve_target(
    target: str, note_paths: set[str], entities: set[str]
) -> tuple[str, str] | None:
    """Resolve to ("note", path), ("entity", value) or None (dangling)."""
    target = target.strip()
    if target in note_paths:
        return "note", target
    with_extension = f"{target}.md"
    if with_extension in note_paths:
        return "note", with_extension
    if target in entities:
        return "entity", target
    return None


def build_graph(notes: dict[str, dict]) -> dict:
    """Build the wiki://graph JSON from a map of wiki-relative path to frontmatter."""
    note_paths = set(notes)
    entity_map = {path: entity_values(meta) for path, meta in notes.items()}
    entities = {value for values in entity_map.values() for value in values}

    edges: list[dict] = []
    dangling: list[dict] = []
    declared = 0
    for path in sorted(notes):
        relations, _ = parse_relations(notes[path])
        seen: set[tuple[str, str]] = set()
        for relation in relations:
            resolved = resolve_target(relation.target, note_paths, entities)
            if resolved is None:
                dangling.append({"source": path, "type": relation.type, "target": relation.target})
                continue
            target_type, target = resolved
            if target_type == "note" and target == path:
                continue
            if (relation.type, target) in seen:
                continue
            seen.add((relation.type, target))
            declared += 1
            edges.append(
                {"source": path, "type": relation.type, "target": target, "target_type": target_type}
            )
        for value in dict.fromkeys(entity_map[path]):
            edges.append(
                {"source": path, "type": APPLIES_TO, "target": value, "target_type": "entity"}
            )

    nodes: list[dict] = [
        {
            "id": path,
            "type": "note",
            "kind": _text_or_none(notes[path].get("kind")),
            "status": _text_or_none(notes[path].get("status")),
        }
        for path in note_paths
    ]
    nodes.extend({"id": value, "type": "entity"} for value in entities)
    nodes.sort(key=lambda node: (node["id"], node["type"]))

    return {
        "nodes": nodes,
        "edges": edges,
        "dangling": dangling,
        "counts": {"notes": len(note_paths), "entities": len(entities), "relations": declared},
    }


def relations_for(graph: dict, path: str) -> dict:
    """Outgoing and inbound relations of one note, each capped at RELATIONS_CAP."""
    out: list[dict] = []
    inbound: list[dict] = []
    for edge in graph.get("edges", []):
        if edge["source"] == path and len(out) < RELATIONS_CAP:
            out.append(
                {"type": edge["type"], "target": edge["target"], "target_type": edge["target_type"]}
            )
        if (
            edge["target"] == path
            and edge["target_type"] == "note"
            and edge["type"] != APPLIES_TO
            and len(inbound) < RELATIONS_CAP
        ):
            inbound.append({"type": edge["type"], "source": edge["source"]})
    return {"out": out, "in": inbound}


def _text_or_none(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _shape(value: Any) -> str:
    return type(value).__name__


def _describe(value: Any) -> str:
    text = repr(value)
    return text if len(text) <= 60 else text[:57] + "..."
