from __future__ import annotations

import json
import os
import re
import sqlite3
import sqlite3
import threading
import logging
import errno
import fnmatch
import functools
import unicodedata
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Callable
from urllib.parse import unquote

import chromadb
import frontmatter
import yaml

from .embeddings import OnnxMiniLmProvider
from .atomic_io import atomic_write_text, make_directories
from .contract import INDEX_SCHEMA_VERSION
from .graph import build_graph, entity_values, parse_relations, relations_for as _graph_relations_for, resolve_target
from .evidence import (
    EvidenceInspector,
    EvidenceReport,
    declared_evidence_report,
    has_git_data,
    read_head_commit,
)
from .verification import (
    QUEUE_REASONS,
    VERIFICATION_RESULTS,
    build_verification_queue,
    parse_verification,
    render_frontmatter_update,
)
from .lexical import (
    SOFTWARE_WORDS,
    has_similar_word,
    is_identifier_like,
    is_written_as_name,
    lexical_terms,
)
from .reranker import load_reranker
from .vector_store_safety import _INDEX_DATABASE_FILES, _has_collection, quarantine_files
from .store import STORE_VERSION, IndexStore
from .settings import Settings
from .text_utils import (
    extract_links,
    markdown_chunks,
    markdown_link_paths,
    merge_contexts_without_overlap,
    relative_md_paths,
    sha256_text,
)

SEMANTIC_SECTIONS = {
    "use this when": "use_this_when",
    "rule": "rule",
    "decision": "decision",
    "rationale": "rationale",
    "consequences": "consequences",
    "do": "do",
    "do not": "do_not",
    "summary": "summary",
    "key facts": "key_facts",
    "steps": "steps",
    "terms": "terms",
    "aliases": "aliases",
    "context": "context",
    "findings": "findings",
    "eliminated approaches": "eliminated_approaches",
    "scope and completeness": "scope_and_completeness",
    "evidence": "evidence",
    "retrieval hints": "retrieval_hints",
    "capability contract": "capability_contract",
    "behavior model": "behavior_model",
    "interaction model": "interaction_model",
    "architecture boundaries": "architecture_boundaries",
    "data and integration contracts": "data_integration_contracts",
    "quality attributes": "quality_attributes",
    "acceptance and verification": "acceptance_verification",
    "reconstruction guidance": "reconstruction_guidance",
    "open questions": "open_questions",
}

CAPABILITY_SECTION_LABELS = {
    "capability_contract": "Capability contract",
    "behavior_model": "Behavior model",
    "interaction_model": "Interaction model",
    "architecture_boundaries": "Architecture boundaries",
    "data_integration_contracts": "Data and integration contracts",
    "quality_attributes": "Quality attributes",
    "acceptance_verification": "Acceptance and verification",
    "reconstruction_guidance": "Reconstruction guidance",
    "open_questions": "Open questions",
}
CAPABILITY_REQUIRED_SECTIONS = {
    "capability_contract": "Capability contract",
    "architecture_boundaries": "Architecture boundaries",
    "acceptance_verification": "Acceptance and verification",
}

SECTION_PRIORITY = {
    "packet": 0,
    "decision": 1,
    "do": 2,
    "do_not": 2,
    "evidence": 3,
    "raw": 4,
}

NOTE_KINDS = {"rule", "decision", "reference", "runbook", "glossary", "investigation"}
NOTE_STATUSES = {"active", "superseded", "deprecated", "pending"}
DEFAULT_NOTE_MAX_LINES = 200
PACKET_EMBEDDING_TOKEN_BUDGET = 240
PACKET_SCORE_BOOST = 0.04
UNVERIFIED_PACKET_PENALTY = 0.03
# Evidence whose anchors disappeared or changed since the note was last verified
# is auto-demoted in ranking so drift self-corrects without a manual audit pass.
EVIDENCE_CHANGED_PENALTY = 0.05
CHANGED_EVIDENCE_STATES = {"missing", "changed_since_verification"}
MAX_RESULTS_PER_SOURCE = 2
INACTIVE_NOTE_STATUSES = {"superseded", "deprecated"}

REQUIRED_SECTIONS = {
    "rule": {
        "use_this_when": "Use this when",
        "rule": "Rule",
        "do": "Do",
        "do_not": "Do not",
        "evidence": "Evidence",
        "retrieval_hints": "Retrieval hints",
    },
    "decision": {
        "use_this_when": "Use this when",
        "decision": "Decision",
        "rationale": "Rationale",
        "consequences": "Consequences",
        "evidence": "Evidence",
        "retrieval_hints": "Retrieval hints",
    },
    "reference": {
        "use_this_when": "Use this when",
        "summary": "Summary",
        "key_facts": "Key facts",
        "evidence": "Evidence",
        "retrieval_hints": "Retrieval hints",
    },
    "runbook": {
        "use_this_when": "Use this when",
        "steps": "Steps",
        "do_not": "Do not",
        "evidence": "Evidence",
        "retrieval_hints": "Retrieval hints",
    },
    "glossary": {
        "terms": "Terms",
        "aliases": "Aliases",
        "retrieval_hints": "Retrieval hints",
    },
    "investigation": {
        "use_this_when": "Use this when",
        "context": "Context",
        "findings": "Findings",
        "eliminated_approaches": "Eliminated approaches",
        "scope_and_completeness": "Scope and completeness",
        "evidence": "Evidence",
        "retrieval_hints": "Retrieval hints",
    },
}

HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$", re.MULTILINE)

LOGGER = logging.getLogger(__name__)

NOTE_URI_PREFIX = "wiki://notes/"
# Names Windows keeps for devices, with or without an extension.
_RESERVED_NAMES = re.compile(r"(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])\s*(?:\..*)?", re.IGNORECASE)
# File systems allow 255 bytes; the staged copy of an atomic write adds up to 14.
_MAX_NAME_BYTES = 240
_MAX_SLUG_BYTES = 120


class InvalidNoteError(Exception):
    """One note cannot be read or parsed. ``str()`` is a reason without host paths."""

    def __init__(self, code: str, reason: str) -> None:
        super().__init__(" ".join(reason.split())[:180])
        self.code = code


class UnavailableNoteError(InvalidNoteError):
    """The system refuses to hand over a note for now: a lock, a permission, a sync client.

    Says nothing about the note, and its size and time will not change when the
    cause goes away. So its index entry stays and the note has to be tried again.
    """

    def __init__(self, error: OSError) -> None:
        super().__init__(
            "temporarily_unreadable", f"temporarily unreadable: {error.strerror or type(error).__name__}"
        )


class EmbeddingModelError(RuntimeError):
    """The model or its tokenizer failed, which no single note is to blame for."""


# System errors that would hit the next note just the same.
_EXHAUSTED = {
    errno.EMFILE, errno.ENFILE, errno.ENOMEM, errno.EAGAIN,
    errno.ENOSPC, getattr(errno, "EDQUOT", errno.ENOSPC), errno.EROFS, errno.EIO,
}
# System errors about what the note asks for, such as a path or argument that is too long.
_REFUSED_REQUESTS = {errno.E2BIG, errno.ENAMETOOLONG, errno.EINVAL, errno.ELOOP}


def _note_problem(error: Exception, roots: tuple[Path, ...]) -> InvalidNoteError | None:
    """The failure to build one note's entry as that note's problem; None when it is not.

    An entry is built from the note's own text, so a failure is about that note
    unless it comes from what all notes share: the embedding model, the
    database, memory, or an exhausted system.
    """
    if isinstance(error, InvalidNoteError):
        return error
    if isinstance(error, (EmbeddingModelError, sqlite3.Error, MemoryError)):
        return None
    if isinstance(error, OSError):
        if error.errno in _EXHAUSTED:
            return None
        if error.errno not in _REFUSED_REQUESTS:
            return UnavailableNoteError(error)
        detail = error.strerror or ""
    else:
        detail = str(error)
        for root in roots:
            detail = detail.replace(str(root), "")
    return InvalidNoteError("unindexable_note", f"cannot be indexed: {type(error).__name__}: {detail}".rstrip(": "))


def _readable_path(rel: str) -> str:
    """A path that can be shown and sent; Linux allows names that are not text."""
    return rel.encode("utf-8", errors="backslashreplace").decode("utf-8")


@dataclass
class SearchResult:
    source_file: str
    chunk_id: str
    score: float
    context: str
    record_type: str = "chunk"
    context_packet: dict[str, Any] | None = None
    metadata: dict[str, Any] | None = None
    # The packet of the note this result comes from, also for chunks. A note that
    # compiles into no packet has only the trust fields here.
    canonical_packet: dict[str, Any] | None = None


@dataclass
class SearchCandidate:
    source_file: str
    chunk_idx: int
    semantic_score: float
    context: str
    record_type: str
    packet: dict[str, Any] | None
    metadata: dict[str, Any]
    lexical_score: float = 0.0
    dense_rank: int | None = None
    lexical_rank: int | None = None
    fused_score: float = 0.0
    evidence_changed_penalty: float = EVIDENCE_CHANGED_PENALTY

    @property
    def trust_delta(self) -> float:
        """Score adjustment that prefers verified owner packets and demotes drift.

        Kept on the 0..1 relevance scale so it applies identically to the dense
        cosine score and to the normalized hybrid fusion score.
        """
        if self.record_type != "packet":
            return 0.0
        delta = PACKET_SCORE_BOOST
        packet = self.packet or {}
        if packet.get("verification_required", packet.get("needs_verification", False)):
            delta -= UNVERIFIED_PACKET_PENALTY
        if str(packet.get("evidence_state", "")) in CHANGED_EVIDENCE_STATES:
            delta -= self.evidence_changed_penalty
        return delta

    @property
    def gate_score(self) -> float:
        """Relevance used for the ``min_relevance`` admission gate."""
        return max(self.semantic_score, self.lexical_score)

    @property
    def ranking_score(self) -> float:
        return max(0.0, min(1.0, self.gate_score + self.trust_delta))

    @property
    def hybrid_score(self) -> float:
        return max(0.0, min(1.0, self.fused_score + self.trust_delta))

    @property
    def note_status(self) -> str:
        value = self.metadata.get("note_status")
        if not value and self.packet:
            value = self.packet.get("status")
        return str(value or "active").strip().lower()


@dataclass
class ContextPacket:
    kind: str
    rule: str
    schema_health: str
    freshness_state: str
    evidence_state: str
    source: str
    last_verified: str | None
    verification_required: bool
    applies_to: list[str]
    do: list[str]
    do_not: list[str]
    evidence: list[str]
    gaps: list[str]
    metadata: dict[str, Any]
    index_text: str
    verification_reasons: list[str] = field(default_factory=list)

    @property
    def needs_verification(self) -> bool:
        """Compatibility alias scheduled for removal in a future tool contract."""
        return self.verification_required


def _string_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    text = str(value).strip()
    return [text] if text else []


def _normalise_date(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    text = str(value).strip()
    if not text:
        return None
    try:
        return date.fromisoformat(text[:10]).isoformat()
    except ValueError:
        return text


def _parse_last_verified(value: str | None) -> date | None:
    if not value:
        return None
    try:
        return date.fromisoformat(value[:10])
    except ValueError:
        return None


def _with_line_endings(text: str, newline: str) -> str:
    normalized = text.replace("\r\n", "\n")
    return normalized if newline == "\n" else normalized.replace("\n", newline)


def _staleness_kinds(settings: Any) -> frozenset[str]:
    kinds = getattr(settings, "staleness_kinds", None)
    return frozenset(kinds) if kinds is not None else frozenset({"rule", "decision"})


def _pending_age_days(metadata: dict[str, Any]) -> int | None:
    """Days since a pending note was captured (or last verified, if no capture date)."""
    started = _parse_last_verified(
        _normalise_date(metadata.get("captured")) or _normalise_date(metadata.get("last_verified"))
    )
    if started is None:
        return None
    return max(0, (date.today() - started).days)


def _age_gap(kind: str, status: str, last_verified: str | None, pending_age: int | None, settings: Any) -> str | None:
    """The gap that depends on today's date, if any."""
    if status == "pending":
        if pending_age is not None and pending_age > int(getattr(settings, "pending_max_days", 7)):
            return f"pending for {pending_age} days; verify and promote or delete it"
        return "pending candidate; not verified"
    if not last_verified:
        return "missing last_verified"
    if _freshness(last_verified, settings) == "stale" and kind in _staleness_kinds(settings):
        return "last_verified exceeds staleness threshold"
    return None


def _is_age_gap(gap: str) -> bool:
    return gap in {
        "pending candidate; not verified",
        "missing last_verified",
        "last_verified exceeds staleness threshold",
    } or (gap.startswith("pending for ") and gap.endswith("; verify and promote or delete it"))


def _freshness(last_verified: str | None, settings: Any) -> str:
    verified = _parse_last_verified(last_verified)
    if verified is None:
        return "unknown"
    return "stale" if verified < date.today() - timedelta(days=settings.staleness_days) else "current"


def _with_current_trust(packet: dict[str, Any], metadata: dict[str, Any], settings: Any) -> dict[str, Any]:
    """The packet with its trust fields as of today.

    Time passes without a note changing, so a stored packet cannot be trusted on
    its age. The compiler and every reader derive these fields here.
    """
    kind = str(packet.get("kind") or "")
    status = str(packet.get("status") or "")
    last_verified = packet.get("last_verified")
    freshness = _freshness(last_verified, settings)
    evidence_state = packet.get("evidence_state")
    gaps = [gap for gap in packet.get("gaps") or [] if not _is_age_gap(gap)]
    if (
        evidence_state == "missing"
        and not packet.get("evidence")
        and "evidence" not in REQUIRED_SECTIONS.get(kind, {"evidence": ""})
    ):
        evidence_state = "not_required"
        gaps = [gap for gap in gaps if gap != "evidence not provided"]
    age_gap = _age_gap(kind, status, last_verified, _pending_age_days(metadata), settings)
    if age_gap:
        gaps.insert(0, age_gap)
    required = (
        packet.get("schema_health") != "complete"
        or status == "pending"
        or evidence_state == "missing"
        or freshness == "unknown"
        or (freshness == "stale" and kind in _staleness_kinds(settings))
        or bool(packet.get("verification_reasons"))
    )
    return {
        **packet,
        "freshness_state": freshness,
        "evidence_state": evidence_state,
        "verification_required": required,
        "needs_verification": required,
        "gaps": gaps,
    }


def _normalise_kind(value: Any, sections: dict[str, str]) -> tuple[str, bool]:
    raw = str(value or "").strip().lower()
    if raw in NOTE_KINDS:
        return raw, True
    if "decision" in sections:
        return "decision", False
    if "findings" in sections or "eliminated_approaches" in sections:
        return "investigation", False
    if "rule" in sections or "do" in sections or "do_not" in sections:
        return "rule", False
    if "steps" in sections:
        return "runbook", False
    if "summary" in sections or "key_facts" in sections:
        return "reference", False
    if "terms" in sections or "aliases" in sections:
        return "glossary", False
    return "reference", False


def _clean_heading(heading: str) -> str:
    return heading.strip().strip("#").strip().rstrip(":").lower()


def parse_semantic_sections(markdown: str) -> dict[str, str]:
    matches = list(HEADING_RE.finditer(markdown))
    sections: dict[str, str] = {}
    for idx, match in enumerate(matches):
        title = _clean_heading(match.group(2))
        key = SEMANTIC_SECTIONS.get(title)
        if not key:
            continue
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(markdown)
        sections[key] = markdown[start:end].strip()
    return sections


def _list_items(text: str) -> list[str]:
    items: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        stripped = re.sub(r"^(?:[-*+]|\d+[.)])\s+", "", stripped).strip()
        if stripped:
            items.append(stripped)
    return items


def _first_sentence(text: str) -> str:
    compact = " ".join(line.strip() for line in text.splitlines() if line.strip())
    if not compact:
        return ""
    match = re.search(r"(.+?[.!?])(?:\s|$)", compact)
    return match.group(1).strip() if match else compact


def _first_content(*values: str, items: list[str] | None = None) -> str:
    for value in values:
        sentence = _first_sentence(value)
        if sentence:
            return sentence
    if items:
        return items[0]
    return ""


def _document_title(markdown: str) -> str:
    match = re.search(r"^#\s+(.+?)\s*$", markdown, re.MULTILINE)
    return match.group(1).strip() if match else ""


def _normalise_path_prefix(path_prefix: str | None) -> str:
    if not path_prefix:
        return ""
    return _without_note_uri(str(path_prefix)).replace("\\", "/").strip().strip("/")


def _path_within_scope(source_file: str, scope: str) -> bool:
    if not scope:
        return True
    normalized = str(source_file).replace("\\", "/").strip("/")
    if scope.endswith(".md"):
        return normalized == scope
    return normalized == scope or normalized.startswith(f"{scope}/")


def _without_note_uri(path: str) -> str:
    """Accept a note's resource URI wherever its path is expected."""
    stripped = path.strip()
    return unquote(stripped[len(NOTE_URI_PREFIX):]) if stripped.startswith(NOTE_URI_PREFIX) else path


def _slugify_note_title(title: str) -> str:
    text = unicodedata.normalize("NFC", str(title or "")).lower()
    slug = re.sub(r"[\W_]+", "-", text).strip("-")
    slug = slug.encode("utf-8")[:_MAX_SLUG_BYTES].decode("utf-8", errors="ignore").strip("-")
    if _RESERVED_NAMES.fullmatch(slug):
        slug += "-note"
    return slug or "capture"


def _yaml_scalar(value: Any) -> str:
    """One line of text as YAML, quoted only where YAML would read something else."""
    text = " ".join(str(value).split())
    return yaml.safe_dump([text], default_flow_style=True, allow_unicode=True, width=float("inf")).strip()[1:-1]


def _text_keys(value: Any) -> Any:
    """Nested mappings with text keys, as JSON needs them; YAML allows any key."""
    if isinstance(value, dict):
        return {key if isinstance(key, str) else str(key): _text_keys(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_text_keys(item) for item in value]
    return value


def _require_portable_path(rel_path: str) -> None:
    """Refuse to create a note that git or another operating system cannot hold."""
    for name in PurePosixPath(rel_path).parts:
        if re.search(r"[\x00-\x1f\x7f:]", name):
            raise ValueError("path must not contain ':' or control characters")
        if name.endswith((".", " ")):
            raise ValueError("path segments must not end with a dot or a space")
        if _RESERVED_NAMES.fullmatch(name):
            raise ValueError(f"path uses a name reserved by Windows: {name}")
        if len(name.encode("utf-8")) > _MAX_NAME_BYTES:
            raise ValueError(f"path segments must be at most {_MAX_NAME_BYTES} bytes")


def _on_disk_path(root: Path, rel_path: Path) -> Path:
    """``root / rel_path`` with the names the folders list.

    On a case-insensitive folder (also when mounted into a Linux container) a
    note opens under any spelling, but links, relations and the index know one.
    """
    current = root
    for position, name in enumerate(rel_path.parts):
        candidate = current / name
        if not candidate.exists():
            return candidate.joinpath(*rel_path.parts[position + 1 :])
        names = os.listdir(current)
        if name not in names:
            def folded(value: str) -> str:
                return unicodedata.normalize("NFC", value).casefold()

            same = [n for n in names if folded(n) == folded(name)] or [
                n for n in names if os.path.samefile(current / n, candidate)
            ]
            candidate = current / same[0] if same else candidate
        current = candidate
    return current


def _hiding_host_paths(method: Callable[..., Any]) -> Callable[..., Any]:
    """Drop the file name from OS errors: it is a path inside the container."""

    @functools.wraps(method)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return method(*args, **kwargs)
        except OSError as error:
            if error.filename is None:
                raise
            raise OSError(error.errno, error.strerror) from error

    return wrapper


def _missing_wiki_links(links: list[str], indexed_paths: set[str]) -> list[str]:
    indexed_stems = {str(Path(path).with_suffix("")).replace("\\", "/") for path in indexed_paths}
    missing: list[str] = []
    for link in links:
        normalized = link.strip().replace("\\", "/").strip("/")
        if not normalized:
            continue
        candidates = {normalized}
        if not normalized.endswith(".md"):
            candidates.add(f"{normalized}.md")
        if PurePosixPath(normalized).name:
            candidates.add(str(PurePosixPath(normalized).with_suffix("")))
        if not any(candidate in indexed_paths or candidate in indexed_stems for candidate in candidates):
            missing.append(link)
    return missing


# State fields that reach the packet; head and changed_anchors do not.
_PACKET_STATE_KEYS = ("has_block", "valid", "baseline", "result", "by", "reasons")
_DELETE_BATCH = 500


@dataclass
class _IndexEntry:
    """What one note contributes to an indexing pass."""

    record: dict[str, Any]
    ids: list[str] = field(default_factory=list)
    texts: list[str] = field(default_factory=list)
    metadatas: list[dict[str, Any]] = field(default_factory=list)
    # The text is the one already indexed: ``ids`` keep their vectors.
    vectors_kept: bool = False
    # Nothing that readers see changed.
    unchanged: bool = False


class KnowledgeIndex:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.settings.kb_root.mkdir(parents=True, exist_ok=True)
        self.store = IndexStore(self.settings.kb_root / "index.db")
        self.client = chromadb.PersistentClient(path=str(self.settings.kb_root / "chroma"))
        try:
            self._upgrade_store_if_needed()
        except BaseException:
            self.store.close()
            raise
        self.collection = self.client.get_or_create_collection("wiki_chunks", metadata={"hnsw:space": "cosine"})
        self.provider = OnnxMiniLmProvider(settings.embedding_model)
        # Document mutations are serialized within this service process so
        # generated capture paths cannot race. Filesystem replacement provides
        # atomic visibility to external readers.
        self._document_mutation_lock = threading.RLock()
        self._graph_cache: tuple[str, dict[str, Any]] | None = None
        self._graph_lock = threading.Lock()
        self._queue_cache: tuple[tuple[str, date], dict[str, Any]] | None = None
        self._diff_cache: dict[tuple[str, str], dict[str, str]] = {}
        self._invalid_notes: dict[str, str] = {}
        self._unreadable_notes: set[str] = set()
        self.reranker = load_reranker(settings)

    def _upgrade_store_if_needed(self) -> None:
        """Start from a clean slate when the store is new or from another version.

        A missing or mismatched ``store_version`` means the manifest and the
        Chroma collection cannot be trusted to agree (for example a schema-7
        volume with ``manifest.json``), so both derived stores are discarded and
        the next reindex rebuilds everything.
        """
        try:
            version = self.store.store_version()
        except sqlite3.DatabaseError as error:
            # Lock, I/O, permission and read-only errors leave a healthy file in
            # place; only a corrupt or non-database file is worth a rebuild.
            code = getattr(error, "sqlite_errorcode", 0) & 0xFF
            if code not in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
                raise
            self._quarantine_damaged_store(error)
            version = None
        if version == STORE_VERSION:
            return
        # A failed drop must abort before the store is reset, or the next start
        # would see a fresh store next to orphaned vectors.
        if _has_collection(self.client, "wiki_chunks"):
            self.client.delete_collection("wiki_chunks")
        (self.settings.kb_root / "manifest.json").unlink(missing_ok=True)
        self.store.reset()

    def _quarantine_damaged_store(self, error: Exception) -> None:
        """Set aside an unreadable index.db so the normal upgrade path rebuilds it."""
        self.store.close()
        moved = quarantine_files(self.settings.kb_root, _INDEX_DATABASE_FILES)
        LOGGER.warning(
            "index.db is unreadable (%s); quarantined %s and rebuilding",
            error,
            ", ".join(map(str, moved)),
        )
        self.store = IndexStore(self.settings.kb_root / "index.db")

    def close(self) -> None:
        """Release the store's SQLite connections; safe to call more than once."""
        self.store.close()

    def _new_evidence_inspector(self) -> EvidenceInspector:
        """Fresh inspector: git state is read at construction, so one per pass."""
        repository_root = getattr(self.settings, "repository_root", self.settings.wiki_root.parent)
        return EvidenceInspector(
            repository_root,
            int(getattr(self.settings, "evidence_max_anchors", 12)),
            repository_root / self.settings.wiki_root.name,
            self._diff_cache,
        )

    def invalid_notes(self) -> dict[str, str]:
        """Notes that search lacks or has in an older text, as {relative path: reason}."""
        return dict(self._invalid_notes)

    def unreadable_notes(self) -> set[str]:
        """The invalid notes that only have to be tried again, by relative path."""
        return set(self._unreadable_notes)

    def _read_note(self, rel: str) -> str:
        """A note's text without a byte order mark; FileNotFoundError when it is gone."""
        try:
            return (self.settings.wiki_root / PurePosixPath(rel)).read_text(encoding="utf-8-sig")
        except FileNotFoundError:
            raise
        except UnicodeDecodeError as error:
            raise InvalidNoteError(
                "unreadable_note", f"not valid UTF-8 text: byte 0x{error.object[error.start]:02x}"
            ) from error
        except OSError as error:
            if error.errno in _EXHAUSTED - {errno.EAGAIN, errno.EIO}:
                raise
            raise UnavailableNoteError(error) from error

    @staticmethod
    def _parse_note(raw: str) -> tuple[dict[str, Any], str]:
        """Metadata and body. Any failure here is about this one note."""
        try:
            parsed = frontmatter.loads(raw)
            return _text_keys(parsed.metadata), parsed.content
        except RecursionError as error:
            reason = "nested too deeply"
            cause: Exception = error
        except yaml.MarkedYAMLError as error:
            # Marks count from the opening fence, which is line 1 of the note.
            mark = error.problem_mark
            reason = (f"line {mark.line + 1}: " if mark else "") + (error.problem or "invalid YAML")
            cause = error
        except TypeError as error:
            reason = "keys must be text other than 'content' and 'handler'"
            cause = error
        except Exception as error:
            reason = str(error)
            cause = error
        raise InvalidNoteError("invalid_frontmatter", f"invalid frontmatter: {reason}") from cause

    @staticmethod
    def _verification_state(
        metadata: dict[str, Any],
        evidence_report: EvidenceReport,
        inspector: EvidenceInspector,
    ) -> tuple[dict[str, Any], list[tuple[str, str]]]:
        """The note's own verification state, and problems found parsing its block.

        Own reasons only; dependency_changed, never_verified and stale come from
        the queue builder. Never raises: any unusable baseline is "unavailable".
        """
        verification, problems = parse_verification(metadata)
        state: dict[str, Any] = {
            "has_block": "verification" in metadata,
            "valid": verification is not None,
            "result": None,
            "by": None,
            "commit": None,
            "head": None,
            "baseline": "none",
            "changed_anchors": [],
            "reasons": [],
        }
        if verification is None:
            return state, problems
        # A YAML number (commit: 1234567) is not a sha; only strings count.
        raw_commit = metadata["verification"].get("commit")
        commit = raw_commit.strip() or None if isinstance(raw_commit, str) else None
        head = inspector.head_commit()
        reasons: set[str] = set()
        changed: tuple[str, ...] | None = None
        if commit is not None:
            changed = inspector.anchors_changed_since(evidence_report, commit)
        if changed is None:
            baseline = "unavailable"
            reasons.add("baseline_unavailable")
        else:
            baseline = "ok"
            if changed:
                reasons.add("evidence_changed")
        if verification.result == "uncertain":
            reasons.add("uncertain")
        state.update(
            result=verification.result,
            by=verification.by,
            commit=commit,
            head=head,
            baseline=baseline,
            changed_anchors=list(changed or ()),
            reasons=[reason for reason in QUEUE_REASONS if reason in reasons],
        )
        return state, problems

    def _read_manifest(self) -> dict[str, Any]:
        manifest = self.store.read_manifest()
        manifest.pop("revision", None)
        return manifest

    def _write_manifest(
        self,
        manifest: dict[str, Any],
        lexical_updates: dict[str, list[tuple[str, str, str]]] | None = None,
        still_unfinished: set[str] | None = None,
    ) -> None:
        self.store.write_manifest(
            {key: value for key, value in manifest.items() if key != "revision"},
            lexical_updates,
            still_unfinished,
        )

    def index_revision(self) -> str:
        return self.store.revision()

    @staticmethod
    def _json_default(value: Any) -> str:
        if isinstance(value, (datetime, date)):
            return value.isoformat()
        return str(value)

    def _build_packet_embedding_document(
        self,
        *,
        rel: str,
        title: str,
        note_id: str,
        use_this_when: str,
        retrieval_hints: list[str],
        aliases: list[str],
        applies_to: list[str],
        primary: str,
        constraints: list[str],
        anti_patterns: list[str],
        key_facts: list[str],
        steps: list[str],
        capability_contract: list[str],
        architecture_boundaries: list[str],
        quality_attributes: list[str],
        acceptance_verification: list[str],
        findings: list[str] | None = None,
        context: str = "",
    ) -> str:
        token_budget = min(PACKET_EMBEDDING_TOKEN_BUDGET, self.provider.max_input_tokens)
        lines: list[str] = []

        def append_line(label: str, value: str, max_value_tokens: int) -> None:
            value = value.strip()
            if not value:
                return
            bounded_value = self._tokenizer("truncate_to_tokens", value, max_value_tokens)
            if not bounded_value:
                return
            candidate = "\n".join([*lines, f"{label}: {bounded_value}"])
            if self._tokenizer("token_count", candidate) <= token_budget:
                lines.append(f"{label}: {bounded_value}")
                return

            low, high = 0, max_value_tokens
            accepted = ""
            while low <= high:
                midpoint = (low + high) // 2
                truncated = self._tokenizer("truncate_to_tokens", value, midpoint)
                candidate = "\n".join([*lines, f"{label}: {truncated}"])
                if truncated and self._tokenizer("token_count", candidate) <= token_budget:
                    accepted = truncated
                    low = midpoint + 1
                else:
                    high = midpoint - 1
            if accepted:
                lines.append(f"{label}: {accepted}")

        # Retrieval identity and routing fields must precede descriptive detail.
        append_line("Title", title, 24)
        append_line("Source", rel, 24)
        append_line("Name", note_id, 16)
        append_line("Use this when", use_this_when, 48)
        append_line("Retrieval hints", "; ".join(retrieval_hints), 48)
        append_line("Aliases", "; ".join(aliases), 32)
        append_line("Applies to", "; ".join(applies_to), 32)
        append_line("Primary contract", primary, 64)
        append_line("Capability contract", "; ".join(capability_contract), 48)
        append_line("Architecture boundaries", "; ".join(architecture_boundaries), 40)
        append_line("Quality attributes", "; ".join(quality_attributes), 32)
        append_line("Verification", "; ".join(acceptance_verification), 32)

        # Only decision-bearing detail competes for the remaining token budget.
        append_line("Constraints", "; ".join(constraints), 48)
        append_line("Anti-patterns", "; ".join(anti_patterns), 40)
        append_line("Key facts", "; ".join(key_facts), 48)
        append_line("Steps", "; ".join(steps), 48)
        append_line("Findings", "; ".join(findings or []), 48)
        append_line("Context", context, 40)

        document = "\n".join(lines)
        if self._tokenizer("token_count", document) > token_budget:
            raise ValueError(
                f"packet embedding document exceeds token budget: {self._tokenizer('token_count', document)} > {token_budget}"
            )
        return document

    def compile_context_packet(
        self,
        rel: str,
        metadata: dict[str, Any],
        body: str,
        evidence_report: EvidenceReport | None = None,
        verification_state: dict[str, Any] | None = None,
    ) -> ContextPacket | None:
        sections = parse_semantic_sections(body)
        kind, explicit_kind = _normalise_kind(metadata.get("kind"), sections)
        note_rule = sections.get("rule", "").strip()
        decision = sections.get("decision", "").strip()
        rationale = sections.get("rationale", "").strip()
        consequences = sections.get("consequences", "").strip()
        summary = sections.get("summary", "").strip()
        do_items = _list_items(sections.get("do", ""))
        do_not_items = _list_items(sections.get("do_not", ""))
        key_facts = _list_items(sections.get("key_facts", ""))
        steps = _list_items(sections.get("steps", ""))
        terms = _list_items(sections.get("terms", ""))
        aliases = _list_items(sections.get("aliases", ""))
        evidence_items = _list_items(sections.get("evidence", ""))
        evidence_report = evidence_report or declared_evidence_report(
            evidence_items,
            int(getattr(self.settings, "evidence_max_anchors", 12)),
        )
        retrieval_hints = _list_items(sections.get("retrieval_hints", ""))
        use_this_when = sections.get("use_this_when", "").strip()
        capability_contract = _list_items(sections.get("capability_contract", ""))
        behavior_model = _list_items(sections.get("behavior_model", ""))
        interaction_model = _list_items(sections.get("interaction_model", ""))
        architecture_boundaries = _list_items(sections.get("architecture_boundaries", ""))
        data_integration_contracts = _list_items(sections.get("data_integration_contracts", ""))
        quality_attributes = _list_items(sections.get("quality_attributes", ""))
        acceptance_verification = _list_items(sections.get("acceptance_verification", ""))
        reconstruction_guidance = _list_items(sections.get("reconstruction_guidance", ""))
        open_questions = _list_items(sections.get("open_questions", ""))
        context = sections.get("context", "").strip()
        findings = _list_items(sections.get("findings", ""))
        eliminated_approaches = _list_items(sections.get("eliminated_approaches", ""))
        scope_and_completeness = sections.get("scope_and_completeness", "").strip()

        if not any([note_rule, decision, summary, do_items, do_not_items, key_facts, steps, terms, aliases, evidence_items, findings, context]):
            return None

        last_verified = _normalise_date(metadata.get("last_verified"))
        gaps: list[str] = []
        schema_issues: list[str] = []
        if not explicit_kind:
            schema_issues.append("missing or invalid kind frontmatter")
        for section_key, section_label in REQUIRED_SECTIONS[kind].items():
            if section_key not in sections:
                schema_issues.append(f"missing {section_label} section")
        note_id = str(metadata.get("id", "") or "").strip()
        if not note_id:
            schema_issues.append("missing id frontmatter")
        note_status = str(metadata.get("status", "") or "").strip()
        if not note_status:
            schema_issues.append("missing status frontmatter")
        elif note_status not in NOTE_STATUSES:
            schema_issues.append(f"invalid status frontmatter: {note_status}")
        gaps.extend(schema_issues)
        if evidence_report.state == "missing":
            gaps.append("evidence not provided")
            if evidence_report.missing_targets:
                gaps[-1] = "missing evidence anchors: " + ", ".join(evidence_report.missing_targets[:4])
        # Changed anchors stay visible in evidence_state/evidence_issues as an audit
        # hint; they are not a gap, because most code changes do not falsify a note.
        if evidence_report.excessive_inventory:
            gaps.append(
                f"evidence inventory has {evidence_report.verifiable_count} anchors; "
                f"prefer at most {evidence_report.max_anchors} owner-level anchors"
            )
        evidence_issues: list[str] = []
        if evidence_report.missing_targets:
            sample = ", ".join(evidence_report.missing_targets[:4])
            remainder = len(evidence_report.missing_targets) - 4
            evidence_issues.append(f"missing: {sample}" + (f" (+{remainder} more)" if remainder > 0 else ""))
        if evidence_report.changed_targets:
            sample = ", ".join(evidence_report.changed_targets[:4])
            remainder = len(evidence_report.changed_targets) - 4
            evidence_issues.append(f"changed: {sample}" + (f" (+{remainder} more)" if remainder > 0 else ""))

        verification_reasons = list((verification_state or {}).get("reasons", []))
        schema_health = "complete" if not schema_issues else "incomplete"

        # Resolved anchor provenance lets agents cite the exact repository file,
        # symbol/locator, and its current trust state instead of re-deriving it.
        evidence_provenance: list[dict[str, str]] = []
        for anchor in evidence_report.anchors[: evidence_report.max_anchors]:
            entry: dict[str, str] = {"target": anchor.target}
            if anchor.locator:
                entry["locator"] = anchor.locator
            if anchor.kind and anchor.kind != "path":
                entry["kind"] = anchor.kind
            entry["state"] = (
                "missing"
                if not anchor.exists
                else ("modified" if anchor.working_tree_state != "clean" else "present")
            )
            evidence_provenance.append(entry)

        rule = _first_content(
            sections.get("capability_contract", ""),
            note_rule,
            decision,
            summary,
            context,
            use_this_when,
            rationale,
            consequences,
            items=do_items or key_facts or steps or findings or terms,
        )
        applies_to = _string_list(metadata.get("applies_to"))

        semantic_metadata = {
            "note_id": str(metadata.get("id", "") or ""),
            "kind": kind,
            "scope": str(metadata.get("scope", "") or ""),
            "status": str(metadata.get("status", "") or ""),
            "use_this_when": use_this_when,
            "rule": note_rule,
            "decision": decision,
            "rationale": rationale,
            "consequences": consequences,
            "summary": summary,
            "constraints": do_items,
            "anti_patterns": do_not_items,
            "key_facts": key_facts,
            "steps": steps,
            "terms": terms,
            "aliases": aliases,
            "evidence": evidence_items,
            "evidence_summary": evidence_report.summary(),
            "evidence_issues": evidence_issues,
            "examples": [],
            "retrieval_hints": retrieval_hints,
            "capability_contract": capability_contract,
            "behavior_model": behavior_model,
            "interaction_model": interaction_model,
            "architecture_boundaries": architecture_boundaries,
            "data_integration_contracts": data_integration_contracts,
            "quality_attributes": quality_attributes,
            "acceptance_verification": acceptance_verification,
            "reconstruction_guidance": reconstruction_guidance,
            "has_open_questions": bool(open_questions),
            "context": context,
            "findings": findings,
            "eliminated_approaches": eliminated_approaches,
            "scope_and_completeness": scope_and_completeness,
        }

        packet = {
            "kind": kind,
            "rule": rule,
            "decision": decision,
            "rationale": rationale,
            "consequences": consequences,
            "schema_health": schema_health,
            "evidence_state": evidence_report.state,
            "source": rel,
            "last_verified": last_verified,
            "verification_reasons": verification_reasons,
            "applies_to": applies_to,
            "do": do_items,
            "do_not": do_not_items,
            "summary": summary,
            "key_facts": key_facts,
            "steps": steps,
            "terms": terms,
            "aliases": aliases,
            "evidence": evidence_items,
            "evidence_summary": evidence_report.summary(),
            "evidence_issues": evidence_issues,
            "evidence_provenance": evidence_provenance,
            "gaps": gaps,
            "status": note_status,
            "capability_contract": capability_contract,
            "behavior_model": behavior_model,
            "interaction_model": interaction_model,
            "architecture_boundaries": architecture_boundaries,
            "data_integration_contracts": data_integration_contracts,
            "quality_attributes": quality_attributes,
            "acceptance_verification": acceptance_verification,
            "reconstruction_guidance": reconstruction_guidance,
            "has_open_questions": bool(open_questions),
            "context": context,
            "findings": findings,
            "eliminated_approaches": eliminated_approaches,
            "scope_and_completeness": scope_and_completeness,
        }
        packet = _with_current_trust(packet, metadata, self.settings)

        index_text = self._build_packet_embedding_document(
            rel=rel,
            title=_document_title(body),
            note_id=str(metadata.get("id", "") or ""),
            use_this_when=use_this_when,
            retrieval_hints=retrieval_hints,
            aliases=aliases,
            applies_to=applies_to,
            primary=rule,
            constraints=do_items,
            anti_patterns=do_not_items,
            key_facts=key_facts,
            steps=steps,
            capability_contract=capability_contract,
            architecture_boundaries=architecture_boundaries,
            quality_attributes=quality_attributes,
            acceptance_verification=acceptance_verification,
            findings=findings,
            context=context,
        )

        return ContextPacket(
            kind=kind,
            rule=rule,
            schema_health=schema_health,
            freshness_state=packet["freshness_state"],
            evidence_state=packet["evidence_state"],
            source=rel,
            last_verified=last_verified,
            verification_required=packet["verification_required"],
            applies_to=applies_to,
            do=do_items,
            do_not=do_not_items,
            evidence=evidence_items,
            gaps=packet["gaps"],
            metadata={**semantic_metadata, "context_packet": packet},
            index_text=index_text,
            verification_reasons=verification_reasons,
        )

    def schema_report(self) -> dict[str, Any]:
        indexed_paths = {str(p).replace("\\", "/") for p in relative_md_paths(self.settings.wiki_root)}
        manifest_files = self._read_manifest().get("files", {})
        records: list[dict[str, Any]] = []
        id_counts: dict[str, int] = {}
        max_note_lines = max(1, int(getattr(self.settings, "note_max_lines", DEFAULT_NOTE_MAX_LINES)))

        evidence_inspector = self._new_evidence_inspector()
        invalid: dict[str, InvalidNoteError] = {}
        for rel in sorted(indexed_paths):
            try:
                raw = self._read_note(rel)
            except FileNotFoundError:
                continue  # deleted since the listing
            except InvalidNoteError as error:
                invalid[rel] = error
                continue
            try:
                metadata, body = self._checked_note(rel, raw)
                sections = parse_semantic_sections(body)
                previous_snapshot = manifest_files.get(rel, {}).get("evidence_snapshot", {})
                evidence_report = evidence_inspector.inspect(
                    _list_items(sections.get("evidence", "")),
                    previous_snapshot,
                )
                kind, explicit_kind = _normalise_kind(metadata.get("kind"), sections)
                links = extract_links(body)
                broken_links = _missing_wiki_links(links, indexed_paths)
                verification_state, verification_problems = self._verification_state(
                    metadata, evidence_report, evidence_inspector
                )
                packet = self.compile_context_packet(rel, metadata, body, evidence_report, verification_state)
            except Exception as error:
                problem = self._problem_of_note(error)
                if problem is None:
                    raise
                invalid[rel] = problem
                continue
            line_count = len(raw.splitlines())
            note_id = str(metadata.get("id", "") or "").strip()
            if note_id:
                id_counts[note_id] = id_counts.get(note_id, 0) + 1
            records.append(
                {
                    "source_file": rel,
                    "line_count": line_count,
                    "metadata": metadata,
                    "sections": sections,
                    "kind": kind,
                    "explicit_kind": explicit_kind,
                    "note_id": note_id,
                    "links": links,
                    "broken_links": broken_links,
                    "evidence_report": evidence_report,
                    "verification_state": verification_state,
                    "verification_problems": verification_problems,
                    "packet": packet,
                }
            )

        entities: set[str] = set()
        for record in records:
            entities.update(entity_values(record["metadata"]))
        relation_count = 0

        files: list[dict[str, Any]] = []
        by_kind: dict[str, int] = {}
        by_status: dict[str, int] = {}
        packet_files = 0
        oversized_files = 0
        files_with_issues = 0
        files_with_errors = 0
        issue_count = 0
        by_severity: dict[str, int] = {"error": 0, "warning": 0, "info": 0}
        pending_max_days = int(getattr(self.settings, "pending_max_days", 7))
        staleness_kinds = _staleness_kinds(self.settings)
        stale_before = date.today() - timedelta(days=self.settings.staleness_days)
        # Per-file reasons come from the queue, as in search, so a report never
        # disagrees with its own verification section.
        verification_queue = self.verification_queue()
        queue_entries = {entry["path"]: entry for entry in verification_queue["queue"]}

        for record in records:
            metadata = record["metadata"]
            sections = record["sections"]
            kind = str(record["kind"])
            evidence_report = record["evidence_report"]
            verification_state = record["verification_state"]
            verification_problems = record["verification_problems"]
            packet = record["packet"]
            missing_sections = [
                section_label
                for section_key, section_label in REQUIRED_SECTIONS[kind].items()
                if section_key not in sections
            ]
            capability_specification = any(key in sections for key in CAPABILITY_SECTION_LABELS)
            missing_capability_sections = [
                section_label
                for section_key, section_label in CAPABILITY_REQUIRED_SECTIONS.items()
                if capability_specification and section_key not in sections
            ]
            last_verified = _normalise_date(metadata.get("last_verified"))
            verified_date = _parse_last_verified(last_verified)
            status = str(metadata.get("status", "") or "").strip()
            issues: list[dict[str, str]] = []

            def add_issue(severity: str, code: str, message: str) -> None:
                issues.append({"severity": severity, "code": code, "message": message})

            if not record["note_id"]:
                add_issue("warning", "missing_id", "missing id frontmatter")
            elif id_counts.get(record["note_id"], 0) > 1:
                add_issue("warning", "duplicate_id", f"duplicate id frontmatter: {record['note_id']}")
            if not record["explicit_kind"]:
                add_issue("error", "missing_or_invalid_kind", "missing or invalid kind frontmatter")
            if not status:
                add_issue("warning", "missing_status", "missing status frontmatter")
            elif status not in NOTE_STATUSES:
                add_issue("warning", "invalid_status", f"status should be one of {sorted(NOTE_STATUSES)}")
            # Pending notes are unverified by definition; their age is tracked instead.
            if status == "pending":
                pending_age = _pending_age_days(metadata)
                if pending_age is not None and pending_age > pending_max_days:
                    add_issue(
                        "warning",
                        "pending_overdue",
                        f"pending for {pending_age} days (limit {pending_max_days}); verify and promote or delete it",
                    )
            elif not last_verified:
                add_issue("error", "missing_last_verified", "missing last_verified frontmatter")
            elif verified_date is None:
                add_issue("error", "invalid_last_verified", "last_verified is not an ISO date")
            elif kind in staleness_kinds and verified_date < stale_before:
                add_issue(
                    "warning",
                    "stale_verification",
                    f"{kind} last verified {last_verified}, older than {self.settings.staleness_days} days",
                )
            if record["line_count"] > max_note_lines:
                add_issue(
                    "warning",
                    "note_too_large",
                    f"note has {record['line_count']} lines; split or condense notes above {max_note_lines} lines",
                )
            for section in missing_sections:
                add_issue("error", "missing_required_section", f"missing {section} section")
            for section in missing_capability_sections:
                add_issue(
                    "warning",
                    "missing_capability_section",
                    f"capability specification is missing {section} section",
                )
            if packet is None:
                add_issue(
                    "error",
                    "packet_not_compiled",
                    "note does not compile into a context packet; add frontmatter and the required sections for its kind",
                )
            for link in record["broken_links"]:
                add_issue("warning", "broken_wiki_link", f"wiki link target not found: {link}")
            for code, message in verification_problems:
                add_issue("warning", code, message)
            relations, relation_problems = parse_relations(record["metadata"])
            for code, message in relation_problems:
                add_issue("warning", code, message)
            broken_relations: list[str] = []
            for relation in relations:
                resolved = resolve_target(relation.target, indexed_paths, entities)
                if resolved is None:
                    broken_relations.append(relation.target)
                    add_issue(
                        "warning",
                        "dangling_relation",
                        f"{relation.type} target not found: {relation.target}",
                    )
                elif resolved == ("note", record["source_file"]):
                    add_issue(
                        "warning",
                        "self_relation",
                        f"{relation.type} relation points at the note itself: {relation.target}",
                    )
            relation_count += len(relations)
            if evidence_report.missing_targets:
                sample = ", ".join(evidence_report.missing_targets[:4])
                remainder = len(evidence_report.missing_targets) - 4
                add_issue(
                    "warning",
                    "missing_evidence_anchors",
                    f"{len(evidence_report.missing_targets)} evidence anchor(s) not found: {sample}"
                    + (f" (+{remainder} more)" if remainder > 0 else ""),
                )
            if evidence_report.changed_targets:
                sample = ", ".join(evidence_report.changed_targets[:4])
                remainder = len(evidence_report.changed_targets) - 4
                # Audit hint only: anchored code changed since the last indexing.
                add_issue(
                    "info",
                    "changed_evidence_anchors",
                    f"{len(evidence_report.changed_targets)} evidence anchor(s) changed: {sample}"
                    + (f" (+{remainder} more)" if remainder > 0 else ""),
                )
            if evidence_report.excessive_inventory:
                add_issue(
                    "warning",
                    "evidence_inventory_too_large",
                    f"{evidence_report.verifiable_count} evidence anchors exceed the owner-level budget of {evidence_report.max_anchors}",
                )

            if packet:
                packet_files += 1
            if record["line_count"] > max_note_lines:
                oversized_files += 1
            # Info findings are audit hints; they do not make a note "have issues".
            actionable = [issue for issue in issues if issue["severity"] != "info"]
            for issue in issues:
                by_severity[issue["severity"]] = by_severity.get(issue["severity"], 0) + 1
            if actionable:
                files_with_issues += 1
                issue_count += len(actionable)
            if any(issue["severity"] == "error" for issue in issues):
                files_with_errors += 1
            by_kind[kind] = by_kind.get(kind, 0) + 1
            if status:
                by_status[status] = by_status.get(status, 0) + 1

            queue_entry = queue_entries.get(record["source_file"])
            files.append(
                {
                    "source_file": record["source_file"],
                    "line_count": record["line_count"],
                    "note_id": record["note_id"],
                    "kind": kind,
                    "explicit_kind": record["explicit_kind"],
                    "status": status,
                    "last_verified": last_verified,
                    "packet_compiled": packet is not None,
                    "schema_health": packet.schema_health if packet else "incomplete",
                    "freshness_state": packet.freshness_state if packet else "unknown",
                    "evidence_state": packet.evidence_state if packet else "missing",
                    "verification_required": (
                        (packet.verification_required if packet else True) or queue_entry is not None
                    ),
                    "needs_verification": packet.needs_verification if packet else True,
                    "verification_reasons": list(queue_entry["reasons"]) if queue_entry else [],
                    "gaps": packet.gaps if packet else ["packet not compiled"],
                    "missing_sections": missing_sections,
                    "capability_specification": capability_specification,
                    "missing_capability_sections": missing_capability_sections,
                    "links": record["links"],
                    "broken_links": record["broken_links"],
                    "relations": [{"type": r.type, "target": r.target} for r in relations],
                    "broken_relations": broken_relations,
                    "evidence_summary": evidence_report.summary(),
                    "evidence_anchors": [anchor.snapshot() for anchor in evidence_report.anchors],
                    "issues": issues,
                }
            )

        for rel, error in invalid.items():
            files_with_issues += 1
            files_with_errors += 1
            issue_count += 1
            by_severity["error"] += 1
            files.append(
                {
                    "source_file": _readable_path(rel),
                    "line_count": 0,
                    "note_id": "",
                    "kind": "",
                    "explicit_kind": False,
                    "status": "",
                    "last_verified": None,
                    "packet_compiled": False,
                    "schema_health": "incomplete",
                    "freshness_state": "unknown",
                    "evidence_state": "missing",
                    "verification_required": True,
                    "needs_verification": True,
                    "verification_reasons": [],
                    "gaps": ["packet not compiled"],
                    "missing_sections": [],
                    "capability_specification": False,
                    "missing_capability_sections": [],
                    "links": [],
                    "broken_links": [],
                    "relations": [],
                    "broken_relations": [],
                    "evidence_summary": declared_evidence_report([]).summary(),
                    "evidence_anchors": [],
                    "issues": [
                        {
                            "severity": "error",
                            "code": error.code,
                            "message": (
                                f"{_readable_path(rel)} is {error}"
                                if isinstance(error, UnavailableNoteError)
                                else f"{_readable_path(rel)} is not indexed: {error}"
                            ),
                        }
                    ],
                }
            )
        files.sort(key=lambda entry: entry["source_file"])

        return {
            "schema_version": INDEX_SCHEMA_VERSION,
            "generated_utc": datetime.now(timezone.utc).isoformat(),
            "wiki_root": str(self.settings.wiki_root),
            "total_files": len(files),
            "summary": {
                "packet_files": packet_files,
                "oversized_files": oversized_files,
                "max_note_lines": max_note_lines,
                "files_with_issues": files_with_issues,
                "files_with_errors": files_with_errors,
                "issue_count": issue_count,
                "relation_count": relation_count,
                "by_severity": by_severity,
                "by_kind": dict(sorted(by_kind.items())),
                "by_status": dict(sorted(by_status.items())),
            },
            "files": files,
            "verification": verification_queue,
        }

    @staticmethod
    def _is_vector_store_corruption(error: BaseException) -> bool:
        message = str(error).lower()
        return "failed to apply logs to the hnsw segment writer" in message

    def _reset_vector_store(self) -> None:
        """Discard only the derived collection and force a complete rebuild.

        Deleting the collection through Chroma (rather than deleting files under
        an open SQLite/HNSW client) preserves Chroma's own bookkeeping. Wiki
        source files are outside ``kb_root`` and are never touched.
        """
        self.client.delete_collection("wiki_chunks")
        self.collection = self.client.get_or_create_collection(
            "wiki_chunks", metadata={"hnsw:space": "cosine"}
        )
        self.store.reset()

    def _reindex_with_recovery(
        self,
        *,
        target_paths: set[str] | None = None,
        cancel_event: threading.Event | None = None,
        progress_callback: Callable[[int, int], None] | None = None,
    ) -> dict[str, int]:
        try:
            return self._reindex_unlocked(
                target_paths=target_paths,
                cancel_event=cancel_event,
                progress_callback=progress_callback,
            )
        except Exception as error:
            if not self._is_vector_store_corruption(error):
                raise
            LOGGER.warning(
                "Corrupt Chroma vector index detected; resetting derived storage and rebuilding"
            )
            self._reset_vector_store()
            return self._reindex_unlocked(
                cancel_event=cancel_event,
                progress_callback=progress_callback,
            )

    def reindex(
        self,
        *,
        cancel_event: threading.Event | None = None,
        progress_callback: Callable[[int, int], None] | None = None,
    ) -> dict[str, int]:
        # The coordinator owns reindex scheduling; this operation itself does
        # not hold a lock while scanning, embedding, or updating Chroma.
        return self._reindex_with_recovery(
            cancel_event=cancel_event,
            progress_callback=progress_callback,
        )

    def reindex_paths(
        self,
        rel_paths: set[str],
        *,
        cancel_event: threading.Event | None = None,
        progress_callback: Callable[[int, int], None] | None = None,
    ) -> dict[str, int]:
        try:
            return self._reindex_paths_unlocked(
                rel_paths,
                cancel_event=cancel_event,
                progress_callback=progress_callback,
            )
        except Exception as error:
            if not self._is_vector_store_corruption(error):
                raise
            LOGGER.warning(
                "Corrupt Chroma vector index detected during targeted indexing; rebuilding"
            )
            self._reset_vector_store()
            return self._reindex_unlocked(
                cancel_event=cancel_event,
                progress_callback=progress_callback,
            )

    def _reindex_paths_unlocked(
        self,
        rel_paths: set[str],
        *,
        cancel_event: threading.Event | None = None,
        progress_callback: Callable[[int, int], None] | None = None,
    ) -> dict[str, int]:
        # Also finish what an interrupted pass started.
        normalized = {path.replace("\\", "/") for path in rel_paths} | self.store.unfinished_paths()
        manifest = self._read_manifest()
        files = manifest.get("files", {})
        # Older manifests do not contain enough dependency information for
        # a safe targeted update. A note used as evidence by another note
        # also requires a full pass so its trust state is refreshed.
        if any("evidence_items" not in record for record in files.values()):
            return self._reindex_unlocked(
                cancel_event=cancel_event,
                progress_callback=progress_callback,
            )
        repository_root = getattr(
            self.settings,
            "repository_root",
            self.settings.wiki_root.parent,
        ).resolve()
        try:
            wiki_prefix = self.settings.wiki_root.resolve().relative_to(repository_root).as_posix()
        except ValueError:
            wiki_prefix = self.settings.wiki_root.name
        changed_targets = normalized | {
            f"{wiki_prefix}/{path}" for path in normalized
        }
        for owner, record in files.items():
            if owner in normalized:
                continue
            evidence_snapshot = record.get("evidence_snapshot", {})
            dependency_hit = False
            for anchor in evidence_snapshot.values():
                target = str(anchor.get("target", "")).replace("\\", "/").rstrip("/")
                kind = str(anchor.get("kind", "path"))
                if kind == "glob":
                    dependency_hit = any(fnmatch.fnmatch(path, target) for path in changed_targets)
                elif kind == "dir":
                    dependency_hit = any(
                        path == target or path.startswith(f"{target}/")
                        for path in changed_targets
                    )
                else:
                    dependency_hit = target in changed_targets
                if dependency_hit:
                    break
            if dependency_hit:
                return self._reindex_unlocked(
                    cancel_event=cancel_event,
                    progress_callback=progress_callback,
                )
        return self._reindex_unlocked(
            target_paths=normalized,
            cancel_event=cancel_event,
            progress_callback=progress_callback,
        )

    def _packet_metadata(self, rel: str, metadata: dict[str, Any], packet: ContextPacket) -> dict[str, Any]:
        return {
            "source_file": rel,
            "chunk_id": "packet",
            "record_type": "packet",
            "section_rank": SECTION_PRIORITY["packet"],
            "note_status": str(metadata.get("status", "") or "").strip().lower(),
            "context_packet": json.dumps(
                packet.metadata["context_packet"],
                default=self._json_default,
            ),
        }

    def _problem_of_note(self, error: Exception) -> InvalidNoteError | None:
        repository_root = getattr(self.settings, "repository_root", self.settings.wiki_root.parent)
        return _note_problem(error, (self.settings.wiki_root, repository_root))

    def _checked_note(self, rel: str, raw: str) -> tuple[dict[str, Any], str]:
        """Metadata and body of a note that can be stored: as JSON, under its own name."""
        rel.encode("utf-8")
        metadata, body = self._parse_note(raw)
        json.dumps(metadata, default=self._json_default)
        return metadata, body

    def _tokenizer(self, operation: str, *args: Any) -> Any:
        try:
            return getattr(self.provider, operation)(*args)
        except Exception as error:
            raise EmbeddingModelError(f"tokenizer failed: {error}") from error

    def _index_entry(
        self, rel: str, raw: str, old: dict[str, Any] | None, evidence_inspector: EvidenceInspector
    ) -> _IndexEntry:
        """Work out what the index needs for one note.

        Uses nothing that is shared but the tokenizer, so that ``_note_problem``
        can tell a failure of the note from a failure of the service.
        """
        digest = sha256_text(raw)
        same_text = bool(
            old and old.get("hash") == digest and old.get("schema_version") == INDEX_SCHEMA_VERSION
        )
        if same_text:
            cached_evidence = old.get("evidence_items")
            if cached_evidence is not None:
                evidence_report = evidence_inspector.inspect(
                    list(cached_evidence),
                    old.get("evidence_snapshot", {}),
                    verification_updated=False,
                )
                cached_state, _ = self._verification_state(
                    old.get("frontmatter", {}), evidence_report, evidence_inspector
                )
                old_state = old.get("verification_state") or {}
                if (
                    old.get("evidence_snapshot", {}) == evidence_report.snapshot
                    and all(
                        old_state.get(key) == cached_state[key]
                        for key in _PACKET_STATE_KEYS
                    )
                ):
                    # Only head/changed_anchors moved: the packet is unchanged,
                    # so refresh the stored state without re-embedding.
                    if old_state.get("changed_anchors") != cached_state["changed_anchors"]:
                        old = {**old, "verification_state": cached_state}
                    return _IndexEntry(old, unchanged=True)

        metadata, body = self._checked_note(rel, raw)
        sections = parse_semantic_sections(body)
        evidence_items = _list_items(sections.get("evidence", ""))
        previous_evidence_snapshot = old.get("evidence_snapshot", {}) if old else {}
        previous_verified = _normalise_date(old.get("frontmatter", {}).get("last_verified")) if old else None
        current_verified = _normalise_date(metadata.get("last_verified"))
        evidence_report = evidence_inspector.inspect(
            evidence_items,
            previous_evidence_snapshot,
            verification_updated=bool(old and current_verified != previous_verified),
        )

        verification_state, _ = self._verification_state(metadata, evidence_report, evidence_inspector)
        doc_record = {
            "hash": digest,
            "schema_version": INDEX_SCHEMA_VERSION,
            # Normalised (inferred from sections when absent), as packets use it.
            "kind": _normalise_kind(metadata.get("kind"), sections)[0],
            "links": extract_links(body),
            "frontmatter": metadata,
            "chunk_ids": [],
            "evidence_snapshot": evidence_report.snapshot,
            "evidence_summary": evidence_report.summary(),
            "evidence_items": evidence_items,
            "verification_state": verification_state,
        }

        packet = self.compile_context_packet(
            rel, metadata, body, evidence_report, verification_state
        )
        packet_texts = [packet.index_text] if packet else []
        packet_ids = [f"{rel}::packet::0"] if packet else []
        packet_metadatas = [self._packet_metadata(rel, metadata, packet)] if packet else []
        if same_text and set(packet_ids) <= set(old.get("chunk_ids", [])):
            # Evidence or verification moved, the text did not: its vectors and
            # keyword rows still hold, only the packet has news.
            doc_record["chunk_ids"] = old["chunk_ids"]
            return _IndexEntry(doc_record, packet_ids, [], packet_metadatas, vectors_kept=True)

        raw_chunks = markdown_chunks(
            body,
            token_budget=min(self.settings.chunk_tokens, self.provider.max_input_tokens),
            token_count=functools.partial(self._tokenizer, "token_count"),
            split_to_token_windows=functools.partial(self._tokenizer, "split_to_token_windows"),
        )
        chunk_texts = [chunk.text for chunk in raw_chunks]
        for text in [*packet_texts, *chunk_texts]:
            text.encode("utf-8")  # YAML can spell characters that no database takes
        chunk_ids = [f"{rel}::chunk::{idx}" for idx in range(len(chunk_texts))]
        chunk_metadatas = [
            {
                "source_file": rel,
                "chunk_id": idx,
                "content_hash": digest,
                "record_type": "chunk",
                "section_rank": SECTION_PRIORITY["raw"],
                "note_status": str(metadata.get("status", "") or "").strip().lower(),
                "heading_path": " > ".join(chunk.heading_path),
                "section_id": chunk.section_id,
            }
            for idx, chunk in enumerate(raw_chunks)
        ]
        doc_record["chunk_ids"] = packet_ids + chunk_ids
        return _IndexEntry(
            doc_record,
            packet_ids + chunk_ids,
            packet_texts + chunk_texts,
            packet_metadatas + chunk_metadatas,
        )

    def _delete_vectors(self, sources: list[str]) -> None:
        # By note rather than by id: an interrupted pass can leave ids that no
        # manifest names, and Chroma's add() ignores an id it already holds.
        for start in range(0, len(sources), _DELETE_BATCH):
            self.collection.delete(where={"source_file": {"$in": sources[start : start + _DELETE_BATCH]}})

    def _store_vectors(
        self,
        entries: dict[str, _IndexEntry],
        removed_paths: set[str],
        cancel_event: threading.Event | None,
    ) -> None:
        kept = [entry for entry in entries.values() if entry.vectors_kept and entry.ids]
        embedded = {rel: entry for rel, entry in entries.items() if not entry.vectors_kept}
        self._delete_vectors(sorted(removed_paths | {rel for rel, entry in embedded.items() if not entry.ids}))
        for start in range(0, len(kept), _DELETE_BATCH):
            batch = kept[start : start + _DELETE_BATCH]
            self.collection.update(
                ids=[record_id for entry in batch for record_id in entry.ids],
                metadatas=[metadata for entry in batch for metadata in entry.metadatas],
            )

        rows = [
            (rel, record_id, text, metadata)
            for rel, entry in embedded.items()
            for record_id, text, metadata in zip(entry.ids, entry.texts, entry.metadatas)
        ]
        batch_size = int(getattr(self.settings, "embedding_batch_size", 64))
        replaced: set[str] = set()
        for start in range(0, len(rows), batch_size):
            if cancel_event and cancel_event.is_set():
                raise RuntimeError("indexing cancelled")
            batch = rows[start : start + batch_size]
            texts = [text for _, _, text, _ in batch]
            vectors = self.provider.embed(texts)
            # Old vectors stay searchable until their replacement is ready.
            sources = sorted({rel for rel, _, _, _ in batch} - replaced)
            self._delete_vectors(sources)
            replaced.update(sources)
            self.collection.add(
                ids=[record_id for _, record_id, _, _ in batch],
                embeddings=vectors,
                documents=texts,
                metadatas=[metadata for _, _, _, metadata in batch],
            )

    def _reindex_unlocked(
        self,
        *,
        target_paths: set[str] | None = None,
        cancel_event: threading.Event | None = None,
        progress_callback: Callable[[int, int], None] | None = None,
    ) -> dict[str, int]:
        """Bring the index up to date with the files.

        A note that cannot be parsed or indexed is skipped and loses its entry; one
        that cannot be read for now keeps it and is named by ``unreadable_notes``.
        Neither stops the others. Any other failure leaves the manifest as it was
        and the touched notes marked, so the next pass redoes exactly those.
        """
        unfinished = self.store.unfinished_paths()
        manifest = self._read_manifest()
        prev = manifest.get("files", {})
        current: dict[str, Any] = dict(prev) if target_paths is not None else {}
        evidence_inspector = self._new_evidence_inspector()

        all_paths = [str(path).replace("\\", "/") for path in relative_md_paths(self.settings.wiki_root)]
        indexed_paths = set(all_paths)
        paths_to_visit = all_paths if target_paths is None else sorted(target_paths & indexed_paths)
        removed_paths = (
            (set(prev) | unfinished) - indexed_paths if target_paths is None else target_paths - indexed_paths
        )
        total_work = len(paths_to_visit) + len(removed_paths)
        processed = len(removed_paths)
        if progress_callback:
            progress_callback(0, total_work)

        entries: dict[str, _IndexEntry] = {}
        # A targeted pass learns nothing about the other notes.
        known = set() if target_paths is None else {_readable_path(rel) for rel in indexed_paths - target_paths}
        invalid = {rel: reason for rel, reason in self._invalid_notes.items() if rel in known}
        unreadable = self._unreadable_notes & known
        for rel in paths_to_visit:
            if cancel_event and cancel_event.is_set():
                raise RuntimeError("indexing cancelled")
            old = prev.get(rel)
            entry: _IndexEntry | None = None
            problem: InvalidNoteError | None = None
            try:
                raw = self._read_note(rel)
            except FileNotFoundError:
                # A concurrent delete/rename may remove a path after the scan.
                # Treat it as removed; the queued targeted request will reconcile
                # any other dependency changes.
                removed_paths.add(rel)
            except InvalidNoteError as error:
                problem = error
            else:
                try:
                    # The manifest cannot vouch for the vectors of an unfinished note.
                    entry = self._index_entry(
                        rel, raw, {**old, "hash": ""} if old and rel in unfinished else old, evidence_inspector
                    )
                except Exception as error:
                    problem = self._problem_of_note(error)
                    if problem is None:
                        raise
                    if problem is not error:
                        LOGGER.warning("Wiki note %s failed", _readable_path(rel), exc_info=True)
            if entry is not None:
                current[rel] = entry.record
                if not entry.unchanged:
                    entries[rel] = entry
            elif isinstance(problem, UnavailableNoteError):
                unreadable.add(rel)
                invalid[rel] = str(problem)
                if old is not None:
                    current[rel] = old
                    invalid[rel] += "; search still has its last indexed text"
                LOGGER.warning("Wiki note %s is %s", rel, invalid[rel])
            elif problem is not None:
                shown = _readable_path(rel)
                invalid[shown] = str(problem)
                LOGGER.warning("Skipping wiki note %s: %s", shown, problem)
                removed_paths.add(rel)
            processed += 1
            if progress_callback:
                progress_callback(processed, total_work)

        # Only what may have vectors: an invalid note is met again on every pass.
        removed_paths = {rel for rel in removed_paths if rel in prev or rel in unfinished}
        for rel in removed_paths:
            current.pop(rel, None)
        if entries or removed_paths:
            self.store.mark_unfinished(unfinished | set(entries) | removed_paths)
            self._store_vectors(entries, removed_paths, cancel_event)

        manifest["files"] = current
        # Keyword rows are built from the texts given to Chroma and committed
        # with the manifest, so both stay in lockstep with the vector store.
        lexical_updates: dict[str, list[tuple[str, str, str]]] = {
            path: [] for path in removed_paths
        }
        for rel, entry in entries.items():
            if entry.vectors_kept:
                continue
            lexical_updates[rel] = [
                (record_id, " ".join(lexical_terms(text)), str(meta.get("note_status", "")))
                for record_id, text, meta in zip(entry.ids, entry.texts, entry.metadatas)
            ]
        self._write_manifest(manifest, lexical_updates, unfinished & unreadable)
        self._invalid_notes = invalid
        self._unreadable_notes = unreadable
        # Warm the note graph here, on the worker thread, so readers hit the cache.
        self.graph()
        return {
            "changed": len(entries),
            "removed": len(removed_paths),
            "invalid": len(invalid),
            "total_files": len(current),
            "scanned": len(paths_to_visit),
            "mode": "targeted" if target_paths is not None else "full",
        }

    @staticmethod
    def _apply_source_diversity(
        eligible: list[SearchCandidate],
        k: int,
    ) -> list[SearchCandidate]:
        selected: list[SearchCandidate] = []
        selected_ids: set[int] = set()
        source_counts: dict[str, int] = {}

        # First pass preserves source diversity using each source's best result.
        for candidate in eligible:
            if candidate.source_file in source_counts:
                continue
            selected.append(candidate)
            selected_ids.add(id(candidate))
            source_counts[candidate.source_file] = 1
            if len(selected) >= k:
                return selected

        # Second pass adds at most one supporting result from an already selected source.
        for candidate in eligible:
            if id(candidate) in selected_ids:
                continue
            if source_counts.get(candidate.source_file, 0) >= MAX_RESULTS_PER_SOURCE:
                continue
            selected.append(candidate)
            source_counts[candidate.source_file] = source_counts.get(candidate.source_file, 0) + 1
            if len(selected) >= k:
                break
        return selected

    @classmethod
    def _order_ranked_candidates(
        cls,
        candidates: list[SearchCandidate],
        include_inactive: bool = False,
        min_relevance: float = 0.0,
    ) -> list[SearchCandidate]:
        eligible = [
            candidate
            for candidate in candidates
            if (include_inactive or candidate.note_status not in INACTIVE_NOTE_STATUSES)
            and candidate.ranking_score >= min_relevance
        ]
        eligible.sort(
            key=lambda candidate: (
                -candidate.ranking_score,
                -candidate.semantic_score,
                candidate.source_file,
                candidate.record_type,
                candidate.chunk_idx,
            )
        )
        return eligible

    @classmethod
    def _select_ranked_candidates(
        cls,
        candidates: list[SearchCandidate],
        k: int,
        include_inactive: bool = False,
        min_relevance: float = 0.0,
    ) -> list[SearchCandidate]:
        return cls._apply_source_diversity(
            cls._order_ranked_candidates(candidates, include_inactive, min_relevance),
            k,
        )

    @classmethod
    def _order_hybrid_candidates(
        cls,
        candidates: list[SearchCandidate],
        include_inactive: bool = False,
        min_relevance: float = 0.0,
    ) -> list[SearchCandidate]:
        """Order the fused dense+lexical pool by reciprocal-rank fusion.

        Admission still honours ``min_relevance`` on the best per-signal score, so
        a strong keyword match survives even when its dense cosine is weak, while
        low-signal dense noise is dropped exactly as in the dense-only path.
        """
        eligible = [
            candidate
            for candidate in candidates
            if (include_inactive or candidate.note_status not in INACTIVE_NOTE_STATUSES)
            and candidate.gate_score >= min_relevance
        ]
        eligible.sort(
            key=lambda candidate: (
                -candidate.hybrid_score,
                -candidate.fused_score,
                -candidate.gate_score,
                candidate.source_file,
                candidate.record_type,
                candidate.chunk_idx,
            )
        )
        return eligible

    @classmethod
    def _select_hybrid_candidates(
        cls,
        candidates: list[SearchCandidate],
        k: int,
        include_inactive: bool = False,
        min_relevance: float = 0.0,
    ) -> list[SearchCandidate]:
        return cls._apply_source_diversity(
            cls._order_hybrid_candidates(candidates, include_inactive, min_relevance),
            k,
        )

    def _rerank_pool(
        self,
        query: str,
        ordered: list[SearchCandidate],
    ) -> list[SearchCandidate]:
        """Reorder the strongest fused candidates with the cross-encoder.

        Only the top ``reranker_top_n`` are cross-encoded (the expensive step);
        the tail keeps its fusion order. Any failure degrades to the input order.
        """
        reranker = self.reranker
        if reranker is None or len(ordered) < 2:
            return ordered
        top_n = max(1, int(getattr(self.settings, "reranker_top_n", 20)))
        head = ordered[:top_n]
        tail = ordered[top_n:]
        try:
            scores = reranker.score(query, [self._rerank_text(c) for c in head])
        except Exception:
            LOGGER.warning("Cross-encoder rerank failed; using fusion order", exc_info=True)
            return ordered
        if not scores or len(scores) != len(head):
            return ordered
        reordered = [
            candidate
            for _, candidate in sorted(
                zip(scores, head),
                key=lambda pair: pair[0],
                reverse=True,
            )
        ]
        return reordered + tail

    def _lexical_search(
        self,
        query: str,
        limit: int,
        source_files: list[str] | None,
        exclude_statuses: set[str],
    ) -> list[tuple[str, float, set[str]]]:
        return self.store.lexical_search(
            list(dict.fromkeys(lexical_terms(query))),
            limit,
            source_files=source_files,
            exclude_statuses=exclude_statuses,
        )

    @staticmethod
    def _chroma_where(
        source_files: list[str] | None, exclude_statuses: set[str]
    ) -> dict[str, Any] | None:
        clauses: list[dict[str, Any]] = []
        if source_files is not None:
            clauses.append({"source_file": {"$in": list(source_files)}})
        if exclude_statuses:
            clauses.append({"note_status": {"$nin": sorted(exclude_statuses)}})
        if not clauses:
            return None
        return clauses[0] if len(clauses) == 1 else {"$and": clauses}

    def _candidate_from_metadata(
        self,
        doc_id: str,
        meta: dict[str, Any],
        doc_text: str,
    ) -> SearchCandidate:
        record_type = str(meta.get("record_type", "chunk"))
        try:
            chunk_idx = int(meta.get("chunk_id", 0))
        except (TypeError, ValueError):
            chunk_idx = 0
        packet = None
        if record_type == "packet":
            try:
                packet_raw = meta.get("context_packet")
                packet = json.loads(str(packet_raw)) if packet_raw else None
            except (TypeError, ValueError, json.JSONDecodeError):
                packet = None
        return SearchCandidate(
            source_file=str(meta.get("source_file", "")),
            chunk_idx=chunk_idx,
            semantic_score=0.0,
            context=str(doc_text or ""),
            record_type=record_type,
            packet=packet,
            metadata=meta,
            evidence_changed_penalty=float(
                getattr(self.settings, "evidence_changed_penalty", EVIDENCE_CHANGED_PENALTY)
            ),
        )

    def _refresh_packets(self, candidates: list[SearchCandidate]) -> None:
        """Give every packet the trust fields of today before ranking uses them."""
        packets = [candidate for candidate in candidates if candidate.packet]
        if not packets:
            return
        records = self.store.note_records({candidate.source_file for candidate in packets})
        for candidate in packets:
            metadata = records.get(candidate.source_file, {}).get("frontmatter") or {}
            candidate.packet = _with_current_trust(candidate.packet, metadata, self.settings)

    def _single_match_counts(self, query_terms: set[str], matched: set[str], text: str) -> bool:
        """Whether one matched word makes a weak dense hit relevant.

        "Loki setup" must find the note on Loki although it never says "setup";
        "Kafka setup" must not find a note only because it says "setup".
        """
        if query_terms == matched:
            return True  # the whole query is there
        return any(
            not (term in SOFTWARE_WORDS or self.provider.is_ordinary_word(term)) or is_written_as_name(text, term)
            for term in matched
        ) or has_similar_word(text, query_terms - matched)

    def _owner_packets(self, ranked: list[SearchCandidate]) -> dict[str, dict[str, Any]]:
        """The canonical packet of every note in the results, by path."""
        owners = {c.source_file: c.packet for c in ranked if c.record_type == "packet" and c.packet}
        missing = sorted({c.source_file for c in ranked} - set(owners))
        if not missing:
            return owners
        fetched = self.collection.get(ids=[f"{rel}::packet::0" for rel in missing], include=["metadatas"])
        found = [
            self._candidate_from_metadata(record_id, meta, "")
            for record_id, meta in zip(fetched.get("ids") or [], fetched.get("metadatas") or [])
            if isinstance(meta, dict)
        ]
        self._refresh_packets(found)
        owners.update({c.source_file: c.packet for c in found if c.packet})
        records = self.store.note_records({rel for rel in missing if rel not in owners})
        for rel in missing:
            if rel in owners:
                continue
            # No packet compiles from this note, as schema_report also says.
            record = records.get(rel, {})
            metadata = record.get("frontmatter") or {}
            owners[rel] = _with_current_trust(
                {
                    "source": rel,
                    "kind": record.get("kind"),
                    "status": str(metadata.get("status", "") or "").strip(),
                    "last_verified": _normalise_date(metadata.get("last_verified")),
                    "schema_health": "incomplete",
                    "evidence_state": "missing",
                    "evidence": record.get("evidence_items") or [],
                    "verification_reasons": list((record.get("verification_state") or {}).get("reasons", [])),
                    "gaps": ["packet not compiled"],
                },
                metadata,
                self.settings,
            )
        return owners

    def _rerank_text(self, candidate: SearchCandidate) -> str:
        if candidate.packet:
            parts = [
                str(candidate.packet.get("source", candidate.source_file)),
                str(candidate.packet.get("rule", "")),
                str(candidate.packet.get("summary", "")),
                str(candidate.packet.get("decision", "")),
                str(candidate.packet.get("context", "")),
            ]
            text = "\n".join(part for part in parts if part).strip()
            if text:
                return text
        return f"{candidate.source_file}\n{candidate.context}".strip()

    def search(
        self,
        query: str,
        top_k: int | None = None,
        include_inactive: bool = False,
        path_prefix: str | None = None,
    ) -> list[SearchResult]:
        requested_k = top_k if top_k is not None and top_k > 0 else self.settings.top_k
        k = min(requested_k, int(getattr(self.settings, "max_top_k", 20)))
        scope = _normalise_path_prefix(path_prefix)
        # Scope and status filters run inside Chroma and the keyword index so the
        # candidate windows hold only eligible records. A scope that covers the
        # whole wiki needs no source filter; one that matches nothing is a miss.
        scope_files: list[str] | None = None
        if scope:
            manifest_paths = self.store.note_paths()
            matched_paths = sorted(p for p in manifest_paths if _path_within_scope(p, scope))
            if not matched_paths:
                return []
            if len(matched_paths) < len(manifest_paths):
                scope_files = matched_paths
        excluded_statuses = set() if include_inactive else set(INACTIVE_NOTE_STATUSES)
        vector = self.provider.embed([query])[0]
        query_args: dict[str, Any] = {
            "query_embeddings": [vector],
            "n_results": min(max(k * 3, k), 60),
            "include": ["documents", "metadatas", "distances"],
        }
        where = self._chroma_where(scope_files, excluded_statuses)
        if where is not None:
            query_args["where"] = where
        res = self.collection.query(**query_args)

        ids = res.get("ids", [[]])[0]
        docs = res.get("documents", [[]])[0]
        metas = res.get("metadatas", [[]])[0]
        distances = res.get("distances", [[]])[0]

        candidates_by_id: dict[str, SearchCandidate] = {}
        dense_order: list[str] = []
        for i, chunk_id in enumerate(ids):
            score = 1.0 - float(distances[i]) if i < len(distances) else 0.0
            meta = metas[i] if i < len(metas) else {}
            # Chroma can return null metadata entries for some rows.
            if not isinstance(meta, dict):
                meta = {}
            source_file = str(meta.get("source_file", ""))
            if scope and not _path_within_scope(source_file, scope):
                continue
            doc_text = docs[i] if i < len(docs) else ""
            candidate = self._candidate_from_metadata(str(chunk_id), meta, doc_text or "")
            candidate.semantic_score = score
            candidate.dense_rank = len(dense_order)
            candidates_by_id[str(chunk_id)] = candidate
            dense_order.append(str(chunk_id))

        hybrid_enabled = bool(getattr(self.settings, "hybrid_search", True))
        lexical_hits = (
            self._lexical_search(
                query,
                int(getattr(self.settings, "lexical_candidates", 50)),
                scope_files,
                excluded_statuses,
            )
            if hybrid_enabled
            else []
        )

        if not lexical_hits:
            # Dense-only path preserves exact behaviour when the lexical index is
            # empty (e.g. cold corpus) or hybrid retrieval is disabled.
            self._refresh_packets(list(candidates_by_id.values()))
            ordered = self._order_ranked_candidates(
                list(candidates_by_id.values()),
                include_inactive,
                self.settings.min_relevance,
            )
        else:
            lexical_min_score = float(getattr(self.settings, "lexical_min_score", 0.35))
            query_terms = set(lexical_terms(query))
            admitted: list[tuple[int, str, float]] = []
            for lex_rank, (doc_id, norm, matched) in enumerate(lexical_hits):
                # Scores are relative to the best hit, so the best one is 1.0 however
                # weak. Only a discriminative match — a rare identifier/code/config
                # key, or at least two distinct query terms — may count as relevance;
                # a single shared common word cannot manufacture a match for an
                # otherwise-negative query.
                discriminative = len(matched) >= 2 or any(is_identifier_like(term) for term in matched)
                existing = candidates_by_id.get(doc_id)
                if existing is not None:
                    # Dense retrieval found it too, so less is needed.
                    existing.lexical_rank = lex_rank
                    if discriminative or self._single_match_counts(query_terms, matched, existing.context):
                        existing.lexical_score = norm
                    continue
                if norm < lexical_min_score or not discriminative:
                    continue
                admitted.append((lex_rank, doc_id, norm))
            if admitted:
                fetched = self.collection.get(
                    ids=[doc_id for _, doc_id, _ in admitted],
                    include=["documents", "metadatas"],
                )
                fetched_docs = fetched.get("documents") or []
                fetched_metas = fetched.get("metadatas") or []
                by_id = {
                    fetched_id: (
                        fetched_metas[pos] if pos < len(fetched_metas) else {},
                        fetched_docs[pos] if pos < len(fetched_docs) else "",
                    )
                    for pos, fetched_id in enumerate(fetched.get("ids") or [])
                }
                for lex_rank, doc_id, norm in admitted:
                    if doc_id not in by_id:
                        continue
                    meta, doc_text = by_id[doc_id]
                    candidate = self._candidate_from_metadata(
                        doc_id, meta if isinstance(meta, dict) else {}, doc_text or ""
                    )
                    if scope and not _path_within_scope(candidate.source_file, scope):
                        continue
                    candidate.lexical_rank = lex_rank
                    candidate.lexical_score = norm
                    candidates_by_id[doc_id] = candidate

            self._refresh_packets(list(candidates_by_id.values()))
            rrf_k = int(getattr(self.settings, "rrf_k", 60))
            dense_weight = float(getattr(self.settings, "dense_weight", 1.0))
            lexical_weight = float(getattr(self.settings, "lexical_weight", 1.0))
            for candidate in candidates_by_id.values():
                fused = 0.0
                if candidate.dense_rank is not None:
                    fused += dense_weight / (rrf_k + candidate.dense_rank + 1)
                if candidate.lexical_rank is not None:
                    fused += lexical_weight / (rrf_k + candidate.lexical_rank + 1)
                candidate.fused_score = fused
            best_fused = max((c.fused_score for c in candidates_by_id.values()), default=0.0)
            if best_fused > 0.0:
                for candidate in candidates_by_id.values():
                    candidate.fused_score /= best_fused

            ordered = self._order_hybrid_candidates(
                list(candidates_by_id.values()),
                include_inactive,
                self.settings.min_relevance,
            )

        ordered = self._rerank_pool(query, ordered)
        ranked = self._apply_source_diversity(ordered, k)
        owners = self._owner_packets(ranked)

        if self.settings.merge_adjacent_window <= 0:
            return [
                SearchResult(
                    source_file=candidate.source_file,
                    chunk_id=str(candidate.chunk_idx),
                    score=candidate.ranking_score,
                    context=candidate.context,
                    record_type=candidate.record_type,
                    context_packet=candidate.packet,
                    metadata=candidate.metadata,
                    canonical_packet=owners.get(candidate.source_file),
                )
                for candidate in ranked
            ]

        needed_ids: set[str] = set()
        for candidate in ranked:
            if candidate.record_type != "chunk":
                continue
            for idx in range(max(0, candidate.chunk_idx - self.settings.merge_adjacent_window), candidate.chunk_idx + self.settings.merge_adjacent_window + 1):
                needed_ids.add(f"{candidate.source_file}::chunk::{idx}")

        neighbor_docs: dict[str, str] = {}
        if needed_ids:
            get_res = self.collection.get(ids=list(needed_ids), include=["documents"])
            fetched_ids = get_res.get("ids", [])
            fetched_docs = get_res.get("documents", [])
            for i, doc_id in enumerate(fetched_ids):
                if i < len(fetched_docs):
                    neighbor_docs[str(doc_id)] = str(fetched_docs[i])

        out: list[SearchResult] = []
        for candidate in ranked:
            if candidate.record_type != "chunk":
                out.append(
                    SearchResult(
                        source_file=candidate.source_file,
                        chunk_id="packet",
                        score=candidate.ranking_score,
                        context=candidate.packet["rule"] if candidate.packet and candidate.packet.get("rule") else candidate.context,
                        record_type=candidate.record_type,
                        context_packet=candidate.packet,
                        metadata=candidate.metadata,
                        canonical_packet=owners.get(candidate.source_file),
                    )
                )
                continue

            merged_parts: list[str] = []
            for idx in range(max(0, candidate.chunk_idx - self.settings.merge_adjacent_window), candidate.chunk_idx + self.settings.merge_adjacent_window + 1):
                doc_id = f"{candidate.source_file}::chunk::{idx}"
                text = neighbor_docs.get(doc_id)
                if text:
                    merged_parts.append(text)

            merged_context = (
                merge_contexts_without_overlap(merged_parts)
                if merged_parts
                else candidate.context
            )
            out.append(
                SearchResult(
                    source_file=candidate.source_file,
                    chunk_id=str(candidate.chunk_idx),
                    score=candidate.ranking_score,
                    context=merged_context,
                    record_type=candidate.record_type,
                    context_packet=candidate.packet,
                    metadata=candidate.metadata,
                    canonical_packet=owners.get(candidate.source_file),
                )
            )
        return out

    def list_docs(self) -> list[str]:
        manifest = self._read_manifest()
        return sorted(manifest.get("files", {}).keys())

    def note_hashes(self) -> dict[str, str]:
        manifest = self._read_manifest()
        return {path: str(record.get("hash", "")) for path, record in manifest.get("files", {}).items()}

    def wiki_signature(self) -> dict[str, list[int]]:
        """Cheap filesystem fingerprint of every wiki note (mtime + size).

        The watcher compares successive signatures to reindex only the notes that
        actually changed, instead of re-scanning and re-embedding the whole wiki
        on every interval. Editor-driven writes already trigger targeted reindex,
        so this only has to catch out-of-band edits.
        """
        signature: dict[str, list[int]] = {}
        for rel in relative_md_paths(self.settings.wiki_root):
            full = self.settings.wiki_root / rel
            try:
                stat = full.stat()
            except OSError:
                continue
            signature[str(rel).replace("\\", "/")] = [stat.st_mtime_ns, stat.st_size]
        return signature

    def _note_summary(self, rel: str, record: dict[str, Any]) -> dict[str, Any]:
        frontmatter_meta = record.get("frontmatter", {}) or {}
        raw_kind = str(frontmatter_meta.get("kind", "") or "").strip().lower()
        kind = raw_kind if raw_kind in NOTE_KINDS else None
        status = str(frontmatter_meta.get("status", "") or "").strip() or None
        last_verified = _normalise_date(frontmatter_meta.get("last_verified"))
        return {
            "path": rel,
            "name": PurePosixPath(rel).name,
            "id": str(frontmatter_meta.get("id", "") or "").strip() or None,
            "kind": kind,
            "status": status,
            "last_verified": last_verified,
            "freshness_state": _freshness(last_verified, self.settings),
            "evidence_summary": record.get("evidence_summary", ""),
        }

    def graph(self) -> dict[str, Any]:
        """Return the note and entity relation graph, cached per manifest change."""
        with self._graph_lock:
            if self._graph_cache is not None and self._graph_cache[0] == self.store.revision():
                return self._graph_cache[1]
            manifest = self.store.read_manifest()
            stamp = manifest["revision"]
            files = manifest.get("files", {})
            graph = build_graph(
                {rel: (record.get("frontmatter") or {}) for rel, record in files.items()}
            )
            self._graph_cache = (stamp, graph)
            return graph

    def verification_queue(self) -> dict[str, Any]:
        """Notes to re-check with reasons, from stored records; cached per manifest change."""
        with self._graph_lock:
            # The queue embeds today's date (staleness), so a new day rebuilds it.
            today = date.today()
            if self._queue_cache is not None and self._queue_cache[0] == (self.store.revision(), today):
                return self._queue_cache[1]
            manifest = self.store.read_manifest()
            stamp = (manifest["revision"], today)
            files = manifest.get("files", {})
            notes = {
                rel: {
                    "frontmatter": record.get("frontmatter") or {},
                    "kind": record.get("kind"),
                    "verification_state": record.get("verification_state") or {},
                }
                for rel, record in files.items()
            }
            graph = build_graph({rel: note["frontmatter"] for rel, note in notes.items()})
            queue = build_verification_queue(
                notes,
                graph,
                today=today,
                staleness_days=self.settings.staleness_days,
                staleness_kinds=_staleness_kinds(self.settings),
            )
            self._queue_cache = (stamp, queue)
            return queue

    def relations_for(self, path: str) -> dict[str, list[dict[str, Any]]]:
        """Outgoing and inbound relations of one note, from the cached graph."""
        return _graph_relations_for(self.graph(), path)

    def tree(
        self,
        path_prefix: str | None = None,
        max_depth: int | None = None,
    ) -> dict[str, Any]:
        """Return a navigable directory tree of indexed notes with light metadata.

        Navigation reads cached manifest frontmatter only; it never recompiles
        packets, so it is cheap enough to call before every retrieval decision.
        Folders nested deeper than ``max_depth`` show a ``note_count`` instead of
        their contents.
        """
        scope = _normalise_path_prefix(path_prefix)
        manifest_files = self._read_manifest().get("files", {})
        notes = [
            self._note_summary(rel, record)
            for rel, record in sorted(manifest_files.items())
            if _path_within_scope(rel, scope)
        ]

        root: dict[str, Any] = {"type": "dir", "name": scope or "", "children": []}
        dir_index: dict[str, dict[str, Any]] = {"": root}

        def ensure_dir(parts: tuple[str, ...]) -> dict[str, Any]:
            key = ""
            parent = root
            for part in parts:
                key = f"{key}/{part}" if key else part
                node = dir_index.get(key)
                if node is None:
                    node = {"type": "dir", "name": part, "children": []}
                    dir_index[key] = node
                    parent["children"].append(node)
                parent = node
            return parent

        scope_parts = tuple(p for p in scope.split("/") if p) if scope and not scope.endswith(".md") else ()
        for note in notes:
            rel_parts = tuple(p for p in PurePosixPath(note["path"]).parts)
            relative_parts = rel_parts[len(scope_parts):] if rel_parts[: len(scope_parts)] == scope_parts else rel_parts
            dir_parts = relative_parts[:-1]
            if max_depth is not None and len(dir_parts) > max(0, max_depth):
                collapsed = ensure_dir(dir_parts[: max(0, max_depth) + 1])
                collapsed["note_count"] = collapsed.get("note_count", 0) + 1
                continue
            parent = ensure_dir(dir_parts)
            parent["children"].append({"type": "note", **note})

        by_kind: dict[str, int] = {}
        by_status: dict[str, int] = {}
        for note in notes:
            key = note["kind"] or "untyped"
            by_kind[key] = by_kind.get(key, 0) + 1
            if note["status"]:
                by_status[note["status"]] = by_status.get(note["status"], 0) + 1

        return {
            "path": scope,
            "generated_utc": datetime.now(timezone.utc).isoformat(),
            "total_notes": len(notes),
            "summary": {
                "by_kind": dict(sorted(by_kind.items())),
                "by_status": dict(sorted(by_status.items())),
            },
            "tree": root,
        }

    @staticmethod
    def compose_investigation_note(
        *,
        title: str,
        context: str,
        findings: list[str],
        use_this_when: str = "",
        eliminated_approaches: list[str] | None = None,
        scope_and_completeness: str = "",
        evidence: list[str] | None = None,
        retrieval_hints: list[str] | None = None,
        applies_to: list[str] | None = None,
        note_id: str | None = None,
        scope: str = "project-specific",
    ) -> str:
        """Render a well-formed, unverified `investigation` note for capture.

        Captured session memory is deliberately written as `status: pending`
        without `last_verified`, so retrieval and audits surface it as an
        advisory candidate that a later Maintain/Audit pass promotes or drops.
        """

        def bullet_block(items: list[str] | None, empty: str) -> str:
            cleaned = [str(item).strip() for item in (items or []) if str(item).strip()]
            if not cleaned:
                return empty
            return "\n".join(f"- {item}" for item in cleaned)

        resolved_id = _slugify_note_title(note_id or title)
        applies_lines = "".join(
            f"\n  - {_yaml_scalar(item)}"
            for item in (applies_to or [])
            if str(item).strip()
        )
        use_this = use_this_when.strip() or f"Retrieving prior findings about {title.strip()}."
        context_text = context.strip() or "Captured from a working session; context not yet consolidated."
        scope_text = (
            scope_and_completeness.strip()
            or "Unverified session capture; scope and completeness not yet confirmed."
        )
        frontmatter_lines = [
            "---",
            f"id: {_yaml_scalar(resolved_id)}",
            "kind: investigation",
            f"scope: {_yaml_scalar(scope.strip() or 'project-specific')}",
            "status: pending",
            # Capture date drives the pending-age warning; it is not a verification.
            f"captured: {date.today().isoformat()}",
            f"applies_to:{applies_lines}" if applies_lines else "applies_to: []",
            "---",
        ]
        body = [
            f"# {title.strip()}",
            "",
            "## Use this when",
            "",
            use_this,
            "",
            "## Context",
            "",
            context_text,
            "",
            "## Findings",
            "",
            bullet_block(findings, "- Not yet recorded."),
            "",
            "## Eliminated approaches",
            "",
            bullet_block(eliminated_approaches, "- None recorded."),
            "",
            "## Scope and completeness",
            "",
            scope_text,
            "",
            "## Evidence",
            "",
            bullet_block(evidence, "- Not yet corroborated against code."),
            "",
            "## Retrieval hints",
            "",
            bullet_block(retrieval_hints, f"- {title.strip()}"),
            "",
        ]
        return "\n".join(frontmatter_lines) + "\n\n" + "\n".join(body)

    @_hiding_host_paths
    def capture(
        self,
        *,
        title: str,
        context: str,
        findings: list[str],
        use_this_when: str = "",
        eliminated_approaches: list[str] | None = None,
        scope_and_completeness: str = "",
        evidence: list[str] | None = None,
        retrieval_hints: list[str] | None = None,
        applies_to: list[str] | None = None,
        path: str | None = None,
    ) -> dict[str, Any]:
        if not str(title or "").strip():
            return {"status": "error", "reason": "title_required"}
        capture_dir = str(getattr(self.settings, "capture_dir", "investigations")).strip("/") or "investigations"
        slug = _slugify_note_title(title)
        with self._document_mutation_lock:
            if path:
                rel_path = str(path).replace("\\", "/").strip("/")
                target = self._resolve_wiki_markdown_path(rel_path)
                if target.exists():
                    return {"status": "conflict", "reason": "destination_exists", "path": rel_path}
                note_id = slug
            else:
                suffix = 1
                while True:
                    note_id = slug if suffix == 1 else f"{slug}-{suffix}"
                    rel_path = f"{capture_dir}/{note_id}.md"
                    if not self._resolve_wiki_markdown_path(rel_path).exists():
                        break
                    suffix += 1
            content = self.compose_investigation_note(
                title=title,
                context=context,
                findings=findings,
                use_this_when=use_this_when,
                eliminated_approaches=eliminated_approaches,
                scope_and_completeness=scope_and_completeness,
                evidence=evidence,
                retrieval_hints=retrieval_hints,
                applies_to=applies_to,
                note_id=note_id,
            )
            result = self.write_doc(rel_path, content)
        if result.get("status") == "ok":
            result["kind"] = "investigation"
            result["note_status"] = "pending"
        return result

    def _resolve_wiki_markdown_path(self, rel_path: str) -> Path:
        if not isinstance(rel_path, str) or not rel_path.strip():
            raise ValueError("path must be a non-empty relative Markdown path")

        rel_path = _without_note_uri(rel_path)
        portable_path = rel_path.replace("\\", "/")
        posix_path = PurePosixPath(portable_path)
        windows_path = PureWindowsPath(rel_path)
        if posix_path.is_absolute() or windows_path.is_absolute() or windows_path.drive:
            raise ValueError("absolute paths are not allowed")
        if any(part in {".", ".."} or part.startswith(".") for part in posix_path.parts):
            raise ValueError("hidden paths and traversal segments are not allowed")
        if posix_path.suffix != ".md":
            raise ValueError("path must target a .md Markdown document")

        wiki_root = self.settings.wiki_root.resolve()
        target = (wiki_root / Path(*posix_path.parts)).resolve()
        try:
            target.relative_to(wiki_root)
        except ValueError as error:
            raise ValueError("path must stay within the canonical wiki root") from error
        return _on_disk_path(wiki_root, target.relative_to(wiki_root))

    @_hiding_host_paths
    def read_doc(self, rel_path: str) -> dict[str, str]:
        target = self._resolve_wiki_markdown_path(rel_path)
        canonical_path = target.relative_to(self.settings.wiki_root.resolve()).as_posix()
        if not target.is_file():
            raise FileNotFoundError(f"note not found: {canonical_path}")
        with target.open("r", encoding="utf-8", newline="") as document:
            content = document.read()
        return {
            "path": canonical_path,
            "content": content,
        }

    @_hiding_host_paths
    def write_doc(self, rel_path: str, content: str) -> dict[str, Any]:
        target = self._resolve_wiki_markdown_path(rel_path)
        canonical_path = target.relative_to(self.settings.wiki_root.resolve()).as_posix()
        with self._document_mutation_lock:
            if not target.exists():
                _require_portable_path(canonical_path)
            atomic_write_text(target, content)
        return {"status": "ok", "path": canonical_path}

    @_hiding_host_paths
    def edit_doc(self, rel_path: str, old_text: str, new_text: str) -> dict[str, Any]:
        """Replace one literal, unique fragment under the document mutation lock."""
        target = self._resolve_wiki_markdown_path(rel_path)
        if not isinstance(old_text, str) or not old_text:
            raise ValueError("old_text must be a non-empty string")
        if not isinstance(new_text, str):
            raise ValueError("new_text must be a string (empty deletes the fragment)")
        canonical_path = target.relative_to(self.settings.wiki_root.resolve()).as_posix()
        with self._document_mutation_lock:
            if not target.is_file():
                return {"status": "conflict", "reason": "not_found", "path": canonical_path}
            with target.open("r", encoding="utf-8", newline="") as document:
                content = document.read()
            # Checkouts with core.autocrlf store notes as CRLF while agents send LF
            # (or vice versa). Match and write in the note's own line-ending style.
            newline = "\r\n" if "\r\n" in content else "\n"
            new_text = _with_line_endings(new_text, newline)
            start = content.find(old_text)
            if start < 0:
                old_text = _with_line_endings(old_text, newline)
                start = content.find(old_text)
            if start < 0:
                return {"status": "conflict", "reason": "text_not_found", "path": canonical_path}
            # Include overlapping occurrences: 'aa' is ambiguous in 'aaa'.
            if content.find(old_text, start + 1) >= 0:
                return {"status": "conflict", "reason": "ambiguous_match", "path": canonical_path}
            updated = content[:start] + new_text + content[start + len(old_text):]
            atomic_write_text(target, updated)
        return {"status": "ok", "path": canonical_path}

    @_hiding_host_paths
    def verify_doc(self, rel_path: str, result: str, scope: str) -> dict[str, Any]:
        """Record an agent verification block in the note's frontmatter."""
        target = self._resolve_wiki_markdown_path(rel_path)
        if result not in VERIFICATION_RESULTS:
            raise ValueError(f"result must be one of {', '.join(VERIFICATION_RESULTS)}")
        scope = scope.strip() if isinstance(scope, str) else ""
        if not scope or len(scope) > 200:
            raise ValueError("scope must be a non-empty string of at most 200 characters")
        canonical_path = target.relative_to(self.settings.wiki_root.resolve()).as_posix()
        today = date.today().isoformat()
        with self._document_mutation_lock:
            if not target.is_file():
                return {"status": "conflict", "reason": "not_found", "path": canonical_path}
            with target.open("r", encoding="utf-8", newline="") as document:
                content = document.read()
            try:
                metadata = frontmatter.loads(content.lstrip("\ufeff")).metadata
            except Exception:
                return {"status": "conflict", "reason": "invalid_frontmatter", "path": canonical_path}
            if str(metadata.get("status", "")).strip().lower() == "pending":
                return {"status": "conflict", "reason": "pending_note", "path": canonical_path}
            verification: dict[str, Any] = {}
            repository_root = getattr(self.settings, "repository_root", self.settings.wiki_root.parent)
            commit = read_head_commit(repository_root)
            if commit is None and has_git_data(repository_root):
                # A block without a commit could never be checked against later changes.
                return {"status": "conflict", "reason": "git_head_unreadable", "path": canonical_path}
            if commit:
                verification["commit"] = commit
            verification.update({"date": today, "by": "agent", "result": result, "scope": scope})
            try:
                updated = render_frontmatter_update(
                    content, verification, today if result == "confirmed" else None
                )
            except ValueError as error:
                if str(error) not in ("no_frontmatter", "invalid_frontmatter"):
                    raise
                return {"status": "conflict", "reason": str(error), "path": canonical_path}
            atomic_write_text(target, updated)
        return {"status": "ok", "path": canonical_path, "verification": verification}

    @staticmethod
    def _link_targets_path(link: str, rel_path: str) -> bool:
        # Wikilinks may include a display alias or a heading/block fragment.
        # Neither changes the note path that must be protected from rename/delete.
        normalized = link.split("|", 1)[0].split("#", 1)[0]
        normalized = normalized.strip().replace("\\", "/").strip("/")
        target = rel_path.replace("\\", "/").strip("/")
        return normalized in {target, str(PurePosixPath(target).with_suffix(""))}

    def _inbound_references(self, rel_path: str) -> tuple[dict[str, Any], dict[str, Any]]:
        """What points at a note: conflict details for blocking references, and other findings.

        Wikilinks and relations name a wiki path, so moving the note breaks them.
        Markdown links do not block. Notes whose relations cannot be read are
        named, because they may depend on the note without anyone knowing.
        """
        links: set[str] = set()
        relations: list[dict[str, str]] = []
        markdown_links: list[str] = []
        unchecked: list[str] = []
        candidates = [path.as_posix() for path in relative_md_paths(self.settings.wiki_root)]
        note_paths = {*candidates, rel_path}
        for candidate in candidates:
            if candidate == rel_path:
                continue
            try:
                raw = (self.settings.wiki_root / candidate).read_text(encoding="utf-8-sig", errors="replace")
            except FileNotFoundError:
                continue
            except OSError:
                unchecked.append(_readable_path(candidate))
                continue
            if any(self._link_targets_path(link, rel_path) for link in extract_links(raw)):
                links.add(candidate)
            if rel_path in markdown_link_paths(raw, candidate):
                markdown_links.append(candidate)
            if "relations" not in raw:
                continue
            try:
                metadata, _ = self._parse_note(raw)
            except InvalidNoteError:
                unchecked.append(_readable_path(candidate))
                continue
            for relation in parse_relations(metadata)[0]:
                if resolve_target(relation.target, note_paths, set()) == ("note", rel_path):
                    links.add(candidate)
                    relations.append({"source": candidate, "type": relation.type})
        blocking: dict[str, Any] = {"inbound_links": sorted(links)} if links else {}
        if relations:
            blocking["inbound_relations"] = relations
        findings = {"markdown_links": markdown_links, "unchecked_notes": unchecked}
        return blocking, {name: paths for name, paths in findings.items() if paths}

    @_hiding_host_paths
    def delete_doc(self, rel_path: str) -> dict[str, Any]:
        target = self._resolve_wiki_markdown_path(rel_path)
        canonical_path = target.relative_to(self.settings.wiki_root.resolve()).as_posix()
        with self._document_mutation_lock:
            if not target.is_file():
                return {
                    "status": "conflict",
                    "reason": "not_found",
                    "path": canonical_path,
                }
            blocking, findings = self._inbound_references(canonical_path)
            if blocking:
                return {
                    "status": "conflict",
                    "reason": "inbound_links_exist",
                    "path": canonical_path,
                    **blocking,
                    **findings,
                }
            target.unlink()
        return {"status": "ok", "path": canonical_path, **findings}

    @_hiding_host_paths
    def rename_doc(
        self,
        source_path: str,
        destination_path: str,
    ) -> dict[str, Any]:
        source = self._resolve_wiki_markdown_path(source_path)
        destination = self._resolve_wiki_markdown_path(destination_path)
        canonical_source = source.relative_to(self.settings.wiki_root.resolve()).as_posix()
        canonical_destination = destination.relative_to(self.settings.wiki_root.resolve()).as_posix()
        with self._document_mutation_lock:
            if not source.is_file():
                return {
                    "status": "conflict",
                    "reason": "not_found",
                    "source_path": canonical_source,
                }
            if destination.exists():
                return {
                    "status": "conflict",
                    "reason": "destination_exists",
                    "source_path": canonical_source,
                    "destination_path": canonical_destination,
                }
            _require_portable_path(canonical_destination)
            blocking, findings = self._inbound_references(canonical_source)
            if blocking:
                return {
                    "status": "conflict",
                    "reason": "inbound_links_exist",
                    "source_path": canonical_source,
                    **blocking,
                    **findings,
                }
            make_directories(destination.parent)
            os.replace(source, destination)
        return {
            "status": "ok",
            "source_path": canonical_source,
            "destination_path": canonical_destination,
            **findings,
        }

