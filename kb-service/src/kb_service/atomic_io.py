from __future__ import annotations

import os
import re
import stat
import tempfile
import time
from pathlib import Path


# `.<note>.md.<tempfile's eight characters>.tmp`, as atomic_write_text stages a note.
_STAGING_NAME = re.compile(r"\..+\.md\.[a-z0-9_]{8}\.tmp")
_STALE_STAGING_SECONDS = 60 * 60
# Names being written by this process. They are random, so the name alone identifies one.
_active_staging: set[str] = set()


def _apply_access(descriptor: int, like: os.stat_result, mode: int) -> None:
    """Best effort: give an open file or folder the owner of ``like`` and ``mode``.

    The service runs as root in its container while the wiki belongs to the
    host user, who must still be able to read and edit what the service writes.
    Mounts without POSIX ownership, or a non-root service, may refuse either
    call; the write itself matters more. What already matches is left alone.
    """
    try:
        current = os.fstat(descriptor)
        if (current.st_uid, current.st_gid) != (like.st_uid, like.st_gid):
            os.fchown(descriptor, like.st_uid, like.st_gid)
    except OSError:
        pass
    try:
        if stat.S_IMODE(os.fstat(descriptor).st_mode) != mode:
            os.fchmod(descriptor, mode)
    except OSError:
        pass


def make_directories(directory: Path) -> None:
    """``mkdir -p`` whose new folders take the owner and mode of their parent."""
    missing: list[Path] = []
    current = directory
    while not current.is_dir() and current != current.parent:
        missing.append(current)
        current = current.parent
    for path in reversed(missing):
        path.mkdir(exist_ok=True)
        if os.name != "posix":
            continue
        parent = path.parent.stat()
        try:
            descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            continue
        try:
            # Keep setgid (shared group folders); never writable by everyone.
            _apply_access(descriptor, parent, stat.S_IMODE(parent.st_mode) & 0o2775 | 0o700)
        finally:
            os.close(descriptor)


def _match_access(descriptor: int, target: Path) -> None:
    """Give the staged file the old file's owner and mode, or defaults from its folder."""
    if os.name != "posix":
        return
    try:
        like = target.stat()
        mode = stat.S_IMODE(like.st_mode) & 0o777
    except OSError:
        like = target.parent.stat()
        mode = stat.S_IMODE(like.st_mode) & 0o664 | 0o600
    _apply_access(descriptor, like, mode)


def atomic_write_text(target: Path, content: str) -> None:
    """Durably stage UTF-8 text beside its target, then replace it atomically."""
    make_directories(target.parent)
    temporary_path: Path | None = None
    staging_name = ""
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="",
            dir=target.parent,
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as temporary:
            # Track the staging file before any operation that can fail, so
            # encoding, write, flush, fsync, and close errors all reach cleanup.
            temporary_path = Path(temporary.name)
            staging_name = temporary_path.name
            _active_staging.add(staging_name)
            temporary.write(content)
            temporary.flush()
            _match_access(temporary.fileno(), target)
            os.fsync(temporary.fileno())
        # Concurrent atomic replacements can briefly collide on Windows while
        # the previous handle closes. Retry the filesystem primitive, never a
        # higher-level lock or request queue.
        for attempt in range(3):
            try:
                os.replace(temporary_path, target)
                temporary_path = None
                break
            except PermissionError:
                if attempt == 2:
                    raise
                time.sleep(0.001)
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)
        _active_staging.discard(staging_name)


def remove_stale_staging_files(wiki_root: Path) -> int:
    """Remove staged notes that a killed process left behind; returns how many.

    Only regular files with our exact name pattern that have not changed for an
    hour, so a write in progress here or in another service on the same folder is
    never touched. Links are not followed, and hidden folders never hold notes.
    Best effort: what cannot be read or removed is skipped.
    """
    removed = 0
    now = time.time()
    for folder, folders, names in os.walk(wiki_root):
        folders[:] = [
            name
            for name in folders
            if not name.startswith(".") and not os.path.islink(os.path.join(folder, name))
        ]
        for name in names:
            if not _STAGING_NAME.fullmatch(name) or name in _active_staging:
                continue
            path = os.path.join(folder, name)
            try:
                info = os.lstat(path)
                if stat.S_ISREG(info.st_mode) and now - info.st_mtime > _STALE_STAGING_SECONDS:
                    os.unlink(path)
                    removed += 1
            except OSError:
                continue
    return removed
