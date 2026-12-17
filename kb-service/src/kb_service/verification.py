"""Verification block parsing and note frontmatter rewrite."""

from __future__ import annotations

import datetime
import json
import re
from dataclasses import dataclass
from datetime import timedelta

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
_FENCE = re.compile(r"-{3,}\s*")


def render_frontmatter_update(
    content: str, verification: dict, last_verified: str | None
) -> str:
    """Replace the verification block (and optionally last_verified) line-wise.

    Everything else, including comments, key order, newline style and the
    body, is preserved byte for byte.
    """
    bom = "\ufeff" if content.startswith("\ufeff") else ""
    text = content[len(bom):]
    nl = "\r\n" if "\r\n" in text.split("\n", 1)[0] + "\n" else "\n"
    lines = text.split(nl)
    if not lines or not _FENCE.fullmatch(lines[0]):
        raise ValueError("no_frontmatter")
    end = next((n for n in range(1, len(lines)) if _FENCE.fullmatch(lines[n])), None)
    if end is None:
        raise ValueError("no_frontmatter")

    front = lines[1:end]
    kept: list[str] = []
    i = 0
    while i < len(front):
        line = front[i]
        if line.startswith("verification:"):
            i += 1
            while i < len(front):
                nxt = front[i]
                if nxt[:1] in (" ", "\t"):
                    i += 1
                    continue
                if not nxt.strip():
                    j = i
                    while j < len(front) and not front[j].strip():
                        j += 1
                    if j < len(front) and front[j][:1] in (" ", "\t"):
                        i = j
                        continue
                break
            continue
        kept.append(line)
        i += 1

    if last_verified is not None:
        for idx, line in enumerate(kept):
            if line.startswith("last_verified:"):
                kept[idx] = f"last_verified: {last_verified}"
                break
        else:
            kept.append(f"last_verified: {last_verified}")

    kept.append("verification:")
    for key in _BLOCK_KEYS:
        value = verification.get(key)
        if value is None:
            continue
        # ASCII escapes keep U+2028/U+2029/U+0085 from splitting the YAML line.
        kept.append(f"  {key}: {json.dumps(str(value), ensure_ascii=True)}")

    return bom + nl.join([lines[0], *kept, *lines[end:]])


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
