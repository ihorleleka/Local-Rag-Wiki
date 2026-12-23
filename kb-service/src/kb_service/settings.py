import logging
import math
import os
from dataclasses import dataclass
from pathlib import Path

LOGGER = logging.getLogger(__name__)
EMBEDDING_MODEL = "all-MiniLM-L6-v2"  # the only model the service ships


def _integer(name: str, default: int) -> int:
    value = os.getenv(name, str(default))
    try:
        return int(value)
    except ValueError:
        raise ValueError(f"{name} must be an integer, got {value!r}") from None


def _number(name: str, default: float) -> float:
    value = os.getenv(name, str(default))
    try:
        number = float(value)
    except ValueError:
        number = math.nan
    if not math.isfinite(number):
        raise ValueError(f"{name} must be a finite number, got {value!r}")
    return number


@dataclass(frozen=True)
class Settings:
    wiki_root: Path
    repository_root: Path
    kb_root: Path
    host: str
    port: int
    mcp_path: str
    health_path: str
    embedding_model: str
    chunk_tokens: int
    top_k: int
    max_top_k: int
    embedding_batch_size: int
    min_relevance: float
    merge_adjacent_window: int
    staleness_days: int
    note_max_lines: int
    evidence_max_anchors: int
    watch_interval_seconds: int
    capture_dir: str
    hybrid_search: bool
    lexical_candidates: int
    rrf_k: int
    dense_weight: float
    lexical_weight: float
    lexical_min_score: float
    evidence_changed_penalty: float
    reranker_enabled: bool
    reranker_model_path: str
    reranker_top_n: int
    # Age warnings matter only for kinds whose silent aging misleads agents.
    staleness_kinds: frozenset[str] = frozenset({"rule", "decision"})
    pending_max_days: int = 7
    resource_page_size: int = 200

    @staticmethod
    def load() -> "Settings":
        wiki_root = Path(os.getenv("KB_WIKI_ROOT", "./wiki")).resolve()
        repository_root = Path(os.getenv("KB_REPOSITORY_ROOT", str(wiki_root.parent))).resolve()
        kb_root = Path(os.getenv("KB_ROOT", "./wiki/.kb")).resolve()
        mcp_path = os.getenv("KB_MCP_PATH", "/mcp/")
        if not mcp_path.startswith("/"):
            mcp_path = f"/{mcp_path}"
        if not mcp_path.endswith("/"):
            mcp_path = f"{mcp_path}/"

        requested_model = os.getenv("KB_EMBEDDING_MODEL", EMBEDDING_MODEL)
        if requested_model != EMBEDDING_MODEL:
            LOGGER.warning(
                "KB_EMBEDDING_MODEL=%s is not supported; using %s", requested_model, EMBEDDING_MODEL
            )

        return Settings(
            wiki_root=wiki_root,
            repository_root=repository_root,
            kb_root=kb_root,
            host=os.getenv("KB_HOST", "0.0.0.0"),
            port=_integer("KB_PORT", 7331),
            mcp_path=mcp_path,
            health_path=os.getenv("KB_HEALTH_PATH", "/health"),
            embedding_model=EMBEDDING_MODEL,
            chunk_tokens=max(32, _integer("KB_CHUNK_TOKENS", 220)),
            top_k=max(1, _integer("KB_TOP_K", 8)),
            max_top_k=max(1, _integer("KB_MAX_TOP_K", 20)),
            embedding_batch_size=max(1, _integer("KB_EMBEDDING_BATCH_SIZE", 64)),
            min_relevance=max(0.0, min(1.0, _number("KB_MIN_RELEVANCE", 0.35))),
            merge_adjacent_window=max(0, _integer("KB_MERGE_ADJACENT_WINDOW", 1)),
            staleness_days=max(1, _integer("KB_STALENESS_DAYS", 90)),
            note_max_lines=max(1, _integer("KB_NOTE_MAX_LINES", 200)),
            evidence_max_anchors=max(1, _integer("KB_EVIDENCE_MAX_ANCHORS", 12)),
            watch_interval_seconds=_integer("KB_WATCH_INTERVAL_SECONDS", 15),
            capture_dir=(os.getenv("KB_CAPTURE_DIR", "investigations").strip("/") or "investigations"),
            hybrid_search=os.getenv("KB_HYBRID_SEARCH", "1").strip().lower() not in {"0", "false", "no", "off"},
            lexical_candidates=max(1, _integer("KB_LEXICAL_CANDIDATES", 50)),
            rrf_k=max(1, _integer("KB_RRF_K", 60)),
            dense_weight=max(0.0, _number("KB_DENSE_WEIGHT", 1.0)),
            lexical_weight=max(0.0, _number("KB_LEXICAL_WEIGHT", 1.0)),
            lexical_min_score=max(0.0, min(1.0, _number("KB_LEXICAL_MIN_SCORE", 0.35))),
            evidence_changed_penalty=max(0.0, min(1.0, _number("KB_EVIDENCE_CHANGED_PENALTY", 0.05))),
            reranker_enabled=os.getenv("KB_RERANKER", "0").strip().lower() in {"1", "true", "yes", "on"},
            reranker_model_path=os.getenv("KB_RERANKER_MODEL_PATH", "").strip(),
            reranker_top_n=max(1, _integer("KB_RERANKER_TOP_N", 20)),
            staleness_kinds=frozenset(
                kind.strip().lower()
                for kind in os.getenv("KB_STALENESS_KINDS", "rule,decision").split(",")
                if kind.strip()
            ),
            pending_max_days=max(1, _integer("KB_PENDING_MAX_DAYS", 7)),
            resource_page_size=max(50, _integer("KB_RESOURCE_PAGE_SIZE", 200)),
        )
