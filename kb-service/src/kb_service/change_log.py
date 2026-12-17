"""Bounded in-memory log of note changes, served to the bridge via /changes."""

from __future__ import annotations

import secrets
import threading
from collections import deque
from typing import Any
from urllib.parse import quote

NOTE_URI_PREFIX = "wiki://notes/"


class ChangeLog:
    def __init__(self, max_entries: int = 256) -> None:
        self.epoch: str = secrets.token_hex(8)
        self.seq: int = 0
        self._entries: deque[dict[str, Any]] = deque(maxlen=max_entries)
        self._lock = threading.Lock()

    def record(self, changes: list[tuple[str, str]]) -> None:
        with self._lock:
            for kind, path in changes:
                self.seq += 1
                self._entries.append(
                    {
                        "seq": self.seq,
                        "kind": kind,
                        "path": path,
                        "uri": NOTE_URI_PREFIX + quote(path, safe="/"),
                    }
                )

    def record_refresh(self, uri: str) -> None:
        """Record that a derived resource changed while no note did.

        Kind ``refreshed`` with an empty path: the bridge sends
        ``resources/updated`` for its subscribers (and the aggregate resources)
        but no ``list_changed``, since no note was created or deleted.
        """
        with self._lock:
            self.seq += 1
            self._entries.append({"seq": self.seq, "kind": "refreshed", "path": "", "uri": uri})

    def since(self, seq: int, epoch: str | None) -> dict[str, Any]:
        with self._lock:
            oldest = self._entries[0]["seq"] if self._entries else self.seq + 1
            reset = epoch != self.epoch or seq < oldest - 1
            events = [] if reset else [dict(e) for e in self._entries if e["seq"] > seq]
            return {"epoch": self.epoch, "seq": self.seq, "events": events, "reset": reset}


def diff_note_hashes(before: dict[str, str], after: dict[str, str]) -> list[tuple[str, str]]:
    changes: list[tuple[str, str]] = []
    for path in sorted(set(before) | set(after)):
        if path not in before:
            changes.append(("created", path))
        elif path not in after:
            changes.append(("deleted", path))
        elif before[path] != after[path]:
            changes.append(("updated", path))
    return changes
