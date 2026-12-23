"""SQLite store for the note manifest and the FTS5 keyword index."""

from __future__ import annotations

import json
import sqlite3
import threading
import weakref
from contextlib import contextmanager
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .text_utils import sha256_text

STORE_VERSION = 1

_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)",
    "CREATE TABLE IF NOT EXISTS notes (path TEXT PRIMARY KEY, record TEXT)",
    "CREATE VIRTUAL TABLE IF NOT EXISTS lexical USING fts5("
    "terms, record_id UNINDEXED, source_file UNINDEXED, note_status UNINDEXED, "
    "tokenize=\"unicode61 tokenchars '._-'\")",
)
_DROP = (
    "DROP TABLE IF EXISTS lexical_vocab",
    "DROP TABLE IF EXISTS lexical",
    "DROP TABLE IF EXISTS notes",
    "DROP TABLE IF EXISTS meta",
)
_COMMON_TERM_RATIO = 0.5


def json_default(value: Any) -> str:
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _revision_of(files: dict[str, Any]) -> str:
    return sha256_text(
        json.dumps(files, sort_keys=True, separators=(",", ":"), default=json_default)
    )


def _quote(term: str) -> str:
    return '"' + term.replace('"', '""') + '"'


class IndexStore:
    def __init__(self, path: Path):
        self.path = Path(path)
        self._local = threading.local()
        self._connections: list[tuple[weakref.ref, sqlite3.Connection]] = []
        self._lock = threading.Lock()

    def _conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(
                self.path, isolation_level=None, check_same_thread=False
            )
            try:
                conn.execute("PRAGMA busy_timeout=5000")
                conn.execute("PRAGMA journal_mode=WAL")
                conn.execute("PRAGMA synchronous=NORMAL")
                for statement in _SCHEMA:
                    conn.execute(statement)
            except BaseException:
                conn.close()
                raise
            self._local.conn = conn
            with self._lock:
                alive = []
                for owner, other in self._connections:
                    thread = owner()
                    if thread is None or not thread.is_alive():
                        try:
                            other.close()
                        except sqlite3.Error:
                            pass
                    else:
                        alive.append((owner, other))
                alive.append((weakref.ref(threading.current_thread()), conn))
                self._connections = alive
        return conn

    @contextmanager
    def snapshot(self) -> Iterator[sqlite3.Connection]:
        """Hold one read transaction so several reads see a single consistent state."""
        conn = self._conn()
        depth = getattr(self._local, "depth", 0)
        if depth == 0:
            conn.execute("BEGIN")
        self._local.depth = depth + 1
        try:
            yield conn
        finally:
            self._local.depth = depth
            if depth == 0:
                conn.execute("COMMIT")

    def reset(self) -> None:
        conn = self._conn()
        conn.execute("BEGIN IMMEDIATE")
        try:
            for statement in _DROP:
                conn.execute(statement)
            for statement in _SCHEMA:
                conn.execute(statement)
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('store_version', ?)",
                (str(STORE_VERSION),),
            )
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise

    def store_version(self) -> int | None:
        row = self._conn().execute(
            "SELECT value FROM meta WHERE key='store_version'"
        ).fetchone()
        return int(row[0]) if row else None

    def read_manifest(self) -> dict[str, Any]:
        with self.snapshot() as conn:
            rows = conn.execute("SELECT path, record FROM notes").fetchall()
            meta = dict(
                conn.execute(
                    "SELECT key, value FROM meta WHERE key IN ('updated_utc', 'revision')"
                ).fetchall()
            )
        return {
            "files": {path: json.loads(record) for path, record in rows},
            "updated_utc": meta.get("updated_utc"),
            "revision": meta.get("revision", _revision_of({})),
        }

    def note_records(self, paths: set[str]) -> dict[str, Any]:
        """The manifest records of the named notes, without reading the others."""
        rows = self._conn().execute(
            "SELECT path, record FROM notes WHERE path IN (SELECT value FROM json_each(?))",
            (json.dumps(sorted(paths)),),
        )
        return {path: json.loads(record) for path, record in rows}

    def mark_unfinished(self, paths: set[str]) -> None:
        """Remember notes whose vectors are about to change.

        ``write_manifest`` clears the mark in the transaction that records the new
        vectors. A mark that is still there means the pass was interrupted, and
        the manifest cannot vouch for the vectors of these notes.
        """
        self._conn().execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES ('unfinished', ?)",
            (json.dumps(sorted(paths)),),
        )

    def unfinished_paths(self) -> set[str]:
        row = self._conn().execute("SELECT value FROM meta WHERE key='unfinished'").fetchone()
        return set(json.loads(row[0])) if row else set()

    def note_paths(self) -> list[str]:
        return [row[0] for row in self._conn().execute("SELECT path FROM notes")]

    def revision(self) -> str:
        row = self._conn().execute(
            "SELECT value FROM meta WHERE key='revision'"
        ).fetchone()
        return row[0] if row else _revision_of({})

    def write_manifest(
        self,
        manifest: dict[str, Any],
        lexical_updates: dict[str, list[tuple[str, str, str]]] | None = None,
        still_unfinished: set[str] | None = None,
    ) -> None:
        """Replace the manifest (and optionally keyword rows) in one transaction.

        Marks of ``mark_unfinished`` are cleared, except for ``still_unfinished``.

        Sets ``manifest["updated_utc"]`` as a side effect.
        """
        files = manifest.get("files", {})
        updated = datetime.now(timezone.utc).isoformat()
        manifest["updated_utc"] = updated
        conn = self._conn()
        conn.execute("BEGIN IMMEDIATE")
        try:
            existing = dict(conn.execute("SELECT path, record FROM notes").fetchall())
            serialized = {
                path: json.dumps(record, default=json_default)
                for path, record in files.items()
            }
            conn.executemany(
                "DELETE FROM notes WHERE path = ?",
                ((path,) for path in existing if path not in serialized),
            )
            conn.executemany(
                "INSERT OR REPLACE INTO notes(path, record) VALUES (?, ?)",
                (
                    (path, record)
                    for path, record in serialized.items()
                    if existing.get(path) != record
                ),
            )
            for key, value in (("updated_utc", updated), ("revision", _revision_of(files))):
                conn.execute(
                    "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", (key, value)
                )
            conn.execute("DELETE FROM meta WHERE key = 'unfinished'")
            if still_unfinished:
                self.mark_unfinished(still_unfinished)
            for source_file, rows in (lexical_updates or {}).items():
                conn.execute("DELETE FROM lexical WHERE source_file = ?", (source_file,))
                conn.executemany(
                    "INSERT INTO lexical(terms, record_id, source_file, note_status) "
                    "VALUES (?, ?, ?, ?)",
                    (
                        (terms, record_id, source_file, (status or "").strip().lower())
                        for record_id, terms, status in rows
                    ),
                )
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise

    def lexical_doc_count(self) -> int:
        return self._conn().execute("SELECT count(*) FROM lexical").fetchone()[0]

    @staticmethod
    def _note_frequency(conn, term: str, cap: int) -> int:
        """Number of distinct notes whose keyword rows contain ``term``, up to ``cap``."""
        try:
            return conn.execute(
                "SELECT count(*) FROM (SELECT DISTINCT source_file FROM lexical "
                "WHERE lexical MATCH ? LIMIT ?)",
                (_quote(term), cap),
            ).fetchone()[0]
        except sqlite3.OperationalError:
            return 0  # a term with no indexable token matches nothing

    def lexical_search(
        self,
        terms: list[str],
        limit: int,
        source_files: list[str] | None = None,
        exclude_statuses: set[str] | None = None,
    ) -> list[tuple[str, float, set[str]]]:
        """Return (record_id, score, matched_terms), best first.

        ``matched_terms`` holds the query terms that survived the document
        frequency filter and appear in the hit; dropped terms never count.
        Frequency is counted per note, so a term repeated across the packet and
        chunks of one note is not "common" in a small wiki.
        """
        unique = list(dict.fromkeys(t for t in terms if t))
        if not unique or limit <= 0:
            return []
        if source_files is not None and not source_files:
            return []
        with self.snapshot() as conn:
            return self._lexical_search(conn, unique, limit, source_files, exclude_statuses)

    def _lexical_search(self, conn, unique, limit, source_files, exclude_statuses):
        total = conn.execute("SELECT count(*) FROM notes").fetchone()[0]
        if not total:
            return []
        max_df = max(1, int(total * _COMMON_TERM_RATIO))
        kept = [
            t for t in unique if 0 < self._note_frequency(conn, t, max_df + 1) <= max_df
        ]
        if not kept:
            return []
        match = " OR ".join(_quote(t) for t in kept)
        sql = (
            "SELECT record_id, terms, bm25(lexical) AS rank FROM lexical "
            "WHERE lexical MATCH ?"
        )
        params: list[Any] = [match]
        if source_files is not None:
            sql += " AND source_file IN (SELECT value FROM json_each(?))"
            params.append(json.dumps(source_files))
        excluded = sorted({s.strip().lower() for s in (exclude_statuses or set())})
        if excluded:
            sql += " AND note_status NOT IN (SELECT value FROM json_each(?))"
            params.append(json.dumps(excluded))
        sql += " ORDER BY rank LIMIT ?"
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()
        if not rows:
            return []
        best = -rows[0][2]
        results = []
        for record_id, hit_terms, rank in rows:
            present = set(hit_terms.lower().split())
            matched = {t for t in kept if t.lower() in present}
            score = (-rank) / best if best > 0 else 1.0
            results.append((record_id, score, matched))
        return results

    def close(self) -> None:
        with self._lock:
            connections, self._connections = self._connections, []
        for _owner, conn in connections:
            try:
                conn.close()
            except sqlite3.Error:
                pass
        self._local = threading.local()
