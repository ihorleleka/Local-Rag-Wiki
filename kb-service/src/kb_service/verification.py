"""Verification block parsing and note frontmatter rewrite."""

from __future__ import annotations

import datetime
import json
import re
from dataclasses import dataclass
from datetime import timedelta

import yaml  # the parser python-frontmatter uses

from .graph import entity_values

VERIFICATION_RESULTS = ("confirmed", "uncertain")
VERIFICATION_BY = ("agent", "human")
QUEUE_REASONS = (
    "evidence_changed",
    "dependency_changed",
    "uncertain",
    "never_verified",
    "stale",
    "baseline_unavailable",
)

_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_BLOCK_KEYS = ("commit", "date", "by", "result", "scope")


@dataclass(frozen=True)
class Verification:
    commit: str | None
    date: str | None
    by: str
    result: str
    scope: str


def _invalid(message: str) -> tuple[None, list[tuple[str, str]]]:
    return None, [("invalid_verification", message)]


def parse_verification(
    metadata: dict,
) -> tuple[Verification | None, list[tuple[str, str]]]:
    if "verification" not in metadata:
        return None, []
    block = metadata["verification"]
    if not isinstance(block, dict):
        return _invalid("verification must be a mapping")
    by = block.get("by")
    if by not in VERIFICATION_BY:
        return _invalid(f"verification.by must be one of {', '.join(VERIFICATION_BY)}")
    result = block.get("result")
    if result not in VERIFICATION_RESULTS:
        return _invalid(
            f"verification.result must be one of {', '.join(VERIFICATION_RESULTS)}"
        )
    raw_date = block.get("date")
    date: str | None
    if raw_date is None:
        date = None
    elif isinstance(raw_date, datetime.datetime):
        return _invalid("verification.date must be YYYY-MM-DD")
    elif isinstance(raw_date, datetime.date):
        date = raw_date.isoformat()
    elif isinstance(raw_date, str) and _ISO_DATE.match(raw_date):
        try:
            datetime.date.fromisoformat(raw_date)
        except ValueError:
            return _invalid("verification.date must be YYYY-MM-DD")
        date = raw_date
    else:
        return _invalid("verification.date must be YYYY-MM-DD")
    commit = block.get("commit")
    commit = None if commit is None else str(commit)
    scope = block.get("scope")
    scope = "" if scope is None else str(scope)
    return Verification(commit, date, by, result, scope), []


# python-frontmatter's YAMLHandler.FM_BOUNDARY is ^-{3,}\s*$ (per line): three or more
# dashes plus optional trailing whitespace. Match it so every note the indexer reads as
# frontmatter can be verified, and keep the original fence lines untouched.
_FENCE = re.compile(r"^-{3,}[^\S\n]*$", re.MULTILINE)
# YAML also ends lines at NEL, LS and PS.
_YAML_LINE = re.compile(r"[^\n\r\x85\u2028\u2029]*(?:\r\n|[\n\r\x85\u2028\u2029])|[^\n\r\x85\u2028\u2029]+")


def _quoted(value: object) -> str:
    """Double-quoted YAML in printable ASCII.

    JSON escapes only work up to U+FFFF: YAML has no surrogate pairs. Escaping
    U+2028/U+2029/U+0085 keeps them from splitting the line.
    """
    return re.sub(
        r"[^\x20-\x7e]",
        lambda match: f"\\U{ord(match[0]):08X}" if ord(match[0]) > 0xFFFF else f"\\u{ord(match[0]):04x}",
        json.dumps(str(value), ensure_ascii=False),
    )


def _top_level(front: str) -> tuple[yaml.Event | None, list[tuple[yaml.Event, yaml.Event, int]]]:
    """The root node's event and its (key, value, end of value) entries, with positions."""
    depth = 0
    root: yaml.Event | None = None
    nodes: list[yaml.Event] = []
    ends: list[int] = []
    for event in yaml.parse(front, Loader=yaml.SafeLoader):
        if isinstance(event, yaml.CollectionEndEvent):
            depth -= 1
            if depth == 1:
                ends[-1] = event.end_mark.index
        elif isinstance(event, yaml.NodeEvent):
            if depth == 0:
                root = event
            elif depth == 1:
                nodes.append(event)
                ends.append(event.end_mark.index)
            if isinstance(event, yaml.CollectionStartEvent):
                depth += 1
    return root, list(zip(nodes[::2], nodes[1::2], ends[1::2]))


def _without_entry(entry: str, column: int) -> str:
    """What stays when a block entry goes: comments no deeper than its key, and what follows it."""
    lines = _YAML_LINE.findall(entry)

    def is_outer_comment(line: str) -> bool:
        return line.lstrip(" ").startswith("#") and len(line) - len(line.lstrip(" ")) <= column

    last = max(n for n, line in enumerate(lines) if line.strip() and not is_outer_comment(line))
    return "".join(line for n, line in enumerate(lines) if n > last or is_outer_comment(line))


def _update_front(front: str, verification: dict, last_verified: str | None, nl: str) -> str:
    root, entries = _top_level(front)
    if root is not None and not isinstance(root, yaml.MappingStartEvent):
        raise ValueError("frontmatter is not a mapping")
    fields = [(key, _quoted(verification[key])) for key in _BLOCK_KEYS if verification.get(key) is not None]
    flow = root is not None and root.flow_style
    flow_block = "{" + ", ".join(f"{key}: {value}" for key, value in fields) + "}"
    column = root.start_mark.column if root is not None else 0

    edits: list[tuple[int, int, str]] = []
    has_block = has_date = False
    starts = [key.start_mark.index - key.start_mark.column for key, _, _ in entries] + [len(front)]
    for n, (key, value, end) in enumerate(entries):
        name = key.value if isinstance(key, yaml.ScalarEvent) else None
        if name == "verification":
            replacement = flow_block if flow else None
        elif name == "last_verified" and last_verified is not None:
            is_block = (
                not value.flow_style  # None for an unindented sequence
                if isinstance(value, yaml.CollectionStartEvent)
                else getattr(value, "style", None) in ("|", ">")
            )
            replacement = None if is_block else last_verified
        else:
            continue
        if replacement is None:
            edits.append((starts[n], starts[n + 1], _without_entry(front[starts[n] : starts[n + 1]], column)))
            continue
        # Only the value changes, so an inline comment after it survives.
        start = value.start_mark.index
        edits.append((start, end, replacement if start < end else f" {replacement}"))
        has_block |= name == "verification"
        has_date |= name == "last_verified"
    updated = front
    for start, end, text in reversed(edits):
        updated = updated[:start] + text + updated[end:]

    add_date = last_verified is not None and not has_date
    if flow:
        added = f"last_verified: {last_verified}, " if add_date else ""
        added += "" if has_block else f"verification: {flow_block}, "
        opening = root.end_mark.index
        return updated[:opening] + added + updated[opening:]
    lines = [f"last_verified: {last_verified}"] if add_date else []
    lines += ["verification:", *(f"  {key}: {value}" for key, value in fields)]
    return updated + "".join(" " * column + line + nl for line in lines)


def _read_back(front: str) -> tuple[object, object, str]:
    """The verification block, last_verified and everything else, as the indexer parses them."""
    metadata = yaml.load(front, Loader=getattr(yaml, "CSafeLoader", yaml.SafeLoader))
    if metadata is None:
        metadata = {}
    if not isinstance(metadata, dict) or not all(isinstance(key, str) for key in metadata):
        raise ValueError("frontmatter is not a mapping with text keys")
    others = [(key, value) for key, value in metadata.items() if key not in ("verification", "last_verified")]
    # repr: NaN equals itself, 1 differs from True, and key order counts.
    return metadata.get("verification"), metadata.get("last_verified"), repr(others)


def render_frontmatter_update(
    content: str, verification: dict, last_verified: str | None
) -> str:
    """Replace the verification block (and optionally last_verified) in place.

    Everything else, including comments, key order, newline style and the
    body, is preserved byte for byte. The result is read back before it is
    returned: ``ValueError("invalid_frontmatter")`` means the note cannot be
    updated safely and must not be written.
    """
    bom = "\ufeff" if content.startswith("\ufeff") else ""
    text = content[len(bom):]
    opening = _FENCE.match(text)
    closing = _FENCE.search(text, opening.end()) if opening else None
    if closing is None:
        raise ValueError("no_frontmatter")
    front = text[opening.end() + 1 : closing.start()]
    nl = "\r\n" if opening[0].endswith("\r") else "\n"
    try:
        updated = _update_front(front, verification, last_verified, nl)
        # python-frontmatter parses from the end of the fence, line break included.
        _, old_date, old_others = _read_back("\n" + front)
        block, date, others = _read_back("\n" + updated)
    except Exception as error:  # YAML errors, and ValueError from values such as 2026-13-45
        raise ValueError("invalid_frontmatter") from error
    expected = {key: str(verification[key]) for key in _BLOCK_KEYS if verification.get(key) is not None}
    date_ok = repr(date) == repr(old_date) if last_verified is None else str(date) == last_verified
    if block != expected or not date_ok or others != old_others:
        raise ValueError("invalid_frontmatter")
    return bom + text[: opening.end() + 1] + updated + text[closing.start() :]


_PROPAGATING_RELATIONS = frozenset({"depends_on", "implements"})


def _parse_date(value: object) -> datetime.date | None:
    if isinstance(value, datetime.datetime):
        return value.date()
    if isinstance(value, datetime.date):
        return value
    if isinstance(value, str) and value.strip():
        try:
            return datetime.date.fromisoformat(value.strip()[:10])
        except ValueError:
            return None
    return None


def _dependency_sources(graph: dict, notes: dict[str, dict], changed: set[str]) -> dict[str, set[str]]:
    """Map note path -> upstream changed note paths reached by one depends_on/implements hop."""
    declaring: dict[str, set[str]] = {}
    for path, note in notes.items():
        for value in entity_values(note.get("frontmatter") or {}):
            declaring.setdefault(value, set()).add(path)
    via: dict[str, set[str]] = {}
    for edge in graph.get("edges", []):
        if edge.get("type") not in _PROPAGATING_RELATIONS:
            continue
        source = edge["source"]
        if edge.get("target_type") == "note":
            upstream = {edge["target"]}
        else:
            upstream = declaring.get(edge["target"], set())
        hit = {path for path in upstream if path in changed and path != source}
        if hit:
            via.setdefault(source, set()).update(hit)
    return via


def build_verification_queue(
    notes: dict[str, dict],
    graph: dict,
    *,
    today: datetime.date,
    staleness_days: int,
    staleness_kinds: frozenset[str],
) -> dict:
    """Queue of notes to re-check. Only active (or status-less) notes qualify."""

    def eligible(note: dict) -> bool:
        status = str((note.get("frontmatter") or {}).get("status") or "").strip().lower()
        return status in ("", "active")

    candidates = {path: note for path, note in notes.items() if eligible(note)}
    changed = {
        path
        for path, note in candidates.items()
        if "evidence_changed" in (note.get("verification_state") or {}).get("reasons", [])
    }
    via = _dependency_sources(graph, candidates, changed)
    stale_before = today - timedelta(days=staleness_days)

    queue: list[dict] = []
    counts: dict[str, int] = {}
    for path in sorted(candidates):
        note = candidates[path]
        meta = note.get("frontmatter") or {}
        state = note.get("verification_state") or {}
        reasons = set(state.get("reasons", []))
        # The indexer stores the normalised kind (inferred from sections when absent).
        kind = str(note.get("kind") or meta.get("kind") or "").strip().lower()
        verified = _parse_date(meta.get("last_verified"))
        if path in via:
            reasons.add("dependency_changed")
        if verified is None:
            reasons.add("never_verified")
        elif kind in staleness_kinds and verified < stale_before:
            reasons.add("stale")
        if not reasons:
            continue
        ordered = [reason for reason in QUEUE_REASONS if reason in reasons]
        for reason in ordered:
            counts[reason] = counts.get(reason, 0) + 1
        block = meta.get("verification")
        queue.append(
            {
                "path": path,
                "kind": kind or None,
                "status": str(meta.get("status") or "").strip() or None,
                "reasons": ordered,
                "changed_anchors": list(state.get("changed_anchors", [])),
                "via": sorted(via.get(path, ())) if "dependency_changed" in reasons else [],
                "verification": block if isinstance(block, dict) else None,
            }
        )
    return {"queue": queue, "counts": counts}
