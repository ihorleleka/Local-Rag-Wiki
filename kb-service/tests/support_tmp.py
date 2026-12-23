"""TemporaryDirectory that releases open index.db and Chroma handles before cleanup.

Windows cannot delete a SQLite or memory-mapped file while it is open, and the
indexer tests build a KnowledgeIndex inside the directory they then remove.
"""

from __future__ import annotations

import gc
import sys
import tempfile
import weakref
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from kb_service.store import IndexStore

_STORES: "weakref.WeakSet[IndexStore]" = weakref.WeakSet()
_original_init = IndexStore.__init__


def _tracking_init(self, path):
    _original_init(self, path)
    _STORES.add(self)


if IndexStore.__init__ is _original_init:
    IndexStore.__init__ = _tracking_init


def _stop_chroma_under(directory: Path) -> None:
    """Stop real Chroma systems persisted inside ``directory``.

    Tests replace ``sys.modules["chromadb"]`` with fakes, so look up the
    submodule that only the real package loads.
    """
    shared = sys.modules.get("chromadb.api.shared_system_client")
    if shared is None:
        return
    systems = shared.SharedSystemClient._identifier_to_system
    for identifier in list(systems):
        if directory in Path(identifier).parents or directory == Path(identifier):
            systems.pop(identifier).stop()


class TemporaryDirectory(tempfile.TemporaryDirectory):
    def cleanup(self):
        for store in list(_STORES):
            store.close()
        _stop_chroma_under(Path(self.name))
        gc.collect()
        super().cleanup()
