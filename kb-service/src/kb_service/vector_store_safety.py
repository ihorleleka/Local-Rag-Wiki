"""Startup isolation and recovery for persisted Chroma vector storage."""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

LOGGER = logging.getLogger(__name__)
_PROBE_ARGUMENT = "--probe-vector-store"
_PROBE_TIMEOUT_SECONDS = 30
_INDEX_DATABASE_FILES = ("index.db", "index.db-wal", "index.db-shm")
_QUARANTINED_NAMES = ("chroma", "manifest.json", *_INDEX_DATABASE_FILES)
_VECTOR_DIMENSIONS = 384  # all-MiniLM-L6-v2, the sole supported embedding model


def _has_collection(client, name: str) -> bool:
    collections = client.list_collections()
    return any(getattr(item, "name", item) == name for item in collections)


def probe_vector_store(settings) -> None:
    """Open and query the persisted HNSW index in an isolated process."""
    import chromadb

    chroma_root = Path(settings.kb_root) / "chroma"
    if not chroma_root.exists():
        return
    client = chromadb.PersistentClient(path=str(chroma_root))
    if not _has_collection(client, "wiki_chunks"):
        return
    collection = client.get_collection("wiki_chunks")
    # ``get`` only consults SQLite. A one-vector query forces Chroma's native
    # HNSW reader to open the persisted segment where corrupt metadata can crash.
    if collection.count() > 0:
        collection.query(
            query_embeddings=[[0.0] * _VECTOR_DIMENSIONS],
            n_results=1,
            include=["metadatas"],
        )


def quarantine_files(root: Path, names: tuple[str, ...] = _QUARANTINED_NAMES) -> list[Path]:
    """Set derived index files aside and drop the copies of earlier quarantines."""
    suffix = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    moved: list[Path] = []
    for name in names:
        path = root / name
        if path.exists():
            moved.append(path.replace(path.with_name(f"{name}.corrupt-{suffix}")))
    if moved:
        for name in _QUARANTINED_NAMES:
            for old in root.glob(f"{name}.corrupt-*"):
                if old in moved:
                    continue
                if old.is_dir():
                    shutil.rmtree(old, ignore_errors=True)
                else:
                    old.unlink(missing_ok=True)
    return moved


def quarantine_vector_store(settings) -> list[Path]:
    """Preserve corrupted derived data, then let normal startup rebuild it."""
    return quarantine_files(Path(settings.kb_root))


def ensure_vector_store_is_safe(settings) -> None:
    """Probe Chroma outside the service process and self-heal a bad index.

    A native HNSW crash cannot be caught by Python in the serving process. The
    probe is deliberately a separate Python process; any nonzero exit leaves the
    parent alive to quarantine only derived index data and start a full rebuild.
    A probe that is slow or cannot start says nothing about the index, which is
    then opened as it is: a slow disk must not cost a healthy index.
    """
    chroma_root = Path(settings.kb_root) / "chroma"
    if not chroma_root.exists():
        return
    command = [sys.executable, "-m", "kb_service", _PROBE_ARGUMENT]
    try:
        result = subprocess.run(
            command,
            env={**os.environ, "KB_VECTOR_STORE_PROBE": "1"},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            timeout=_PROBE_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        LOGGER.warning("Chroma startup probe did not finish; keeping the index: %s", error)
        return
    if result.returncode == 0:
        return
    LOGGER.warning(
        "Chroma startup probe exited with %s; quarantining derived index: %s",
        result.returncode,
        (result.stderr or "").strip()[-1000:],
    )
    quarantined = quarantine_vector_store(settings)
    LOGGER.warning("Quarantined corrupt Chroma data: %s", ", ".join(map(str, quarantined)))
