"""TemporaryDirectory that releases open index.db handles before cleanup.

Windows cannot delete a SQLite file while a connection is open, and the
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


class TemporaryDirectory(tempfile.TemporaryDirectory):
    def cleanup(self):
        for store in list(_STORES):
            store.close()
        gc.collect()
        super().cleanup()
