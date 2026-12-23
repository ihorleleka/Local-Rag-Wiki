from __future__ import annotations

import os
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch


SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from kb_service.atomic_io import atomic_write_text, make_directories, remove_stale_staging_files


class AtomicWriteTests(unittest.TestCase):
    def test_preserves_utf8_and_newlines_and_creates_parents(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "nested" / "note.md"
            content = "# Café\r\nUnicode: λ\n"
            atomic_write_text(target, content)
            self.assertEqual(target.read_bytes(), content.encode("utf-8"))
            self.assertEqual(list(target.parent.iterdir()), [target])

    def test_encoding_failure_cleans_staging_file_and_preserves_original(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "note.md"
            target.write_text("original", encoding="utf-8")
            with self.assertRaises(UnicodeEncodeError):
                atomic_write_text(target, "invalid surrogate: \ud800")
            self.assertEqual(target.read_text(encoding="utf-8"), "original")
            self.assertEqual(list(target.parent.iterdir()), [target])

    def test_fsync_failure_cleans_staging_file_and_preserves_original(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "manifest.json"
            target.write_text("{}", encoding="utf-8")
            with patch("kb_service.atomic_io.os.fsync", side_effect=OSError("disk failure")):
                with self.assertRaisesRegex(OSError, "disk failure"):
                    atomic_write_text(target, '{"changed": true}')
            self.assertEqual(target.read_text(encoding="utf-8"), "{}")
            self.assertEqual(list(target.parent.iterdir()), [target])

    def test_failed_creation_leaves_no_staging_file_or_target(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "note.md"
            with patch("kb_service.atomic_io.os.fsync", side_effect=OSError("disk failure")):
                with self.assertRaises(OSError):
                    atomic_write_text(target, "new note")
            self.assertEqual(list(target.parent.iterdir()), [])

    def test_transient_permission_error_retries_replacement(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "note.md"
            real_replace = os.replace
            calls = 0

            def replace(source, destination):
                nonlocal calls
                calls += 1
                if calls < 3:
                    raise PermissionError("temporarily busy")
                return real_replace(source, destination)

            with patch("kb_service.atomic_io.os.replace", side_effect=replace), patch("kb_service.atomic_io.time.sleep") as sleep:
                atomic_write_text(target, "replacement")
            self.assertEqual(calls, 3)
            self.assertEqual(sleep.call_count, 2)
            self.assertEqual(target.read_text(encoding="utf-8"), "replacement")
            self.assertEqual(list(target.parent.iterdir()), [target])

    def test_persistent_permission_error_is_bounded_and_cleans_staging(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "note.md"
            target.write_text("original", encoding="utf-8")
            with (
                patch("kb_service.atomic_io.os.replace", side_effect=PermissionError("busy")) as replace,
                patch("kb_service.atomic_io.time.sleep") as sleep,
            ):
                with self.assertRaises(PermissionError):
                    atomic_write_text(target, "replacement")
            self.assertEqual(replace.call_count, 3)
            self.assertEqual(sleep.call_count, 2)
            self.assertEqual(target.read_text(encoding="utf-8"), "original")
            self.assertEqual(list(target.parent.iterdir()), [target])


class StaleStagingFileTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.wiki = self.base / "wiki"
        (self.wiki / "sub").mkdir(parents=True)

    def make(self, path: Path, hours: float = 48) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x", encoding="utf-8")
        moment = time.time() - hours * 3600
        os.utime(path, (moment, moment))
        return path

    def test_a_killed_write_is_cleaned_up_later(self) -> None:
        # A real leftover: the process ends between staging and replacing.
        script = (
            "import os, sys; from pathlib import Path; from kb_service import atomic_io;"
            "atomic_io.os.replace = lambda *args: os._exit(9);"
            "atomic_io.atomic_write_text(Path(sys.argv[1]), 'x')"
        )
        target = self.wiki / "sub" / "Note caf\u00e9.md"
        environment = {**os.environ, "PYTHONPATH": str(SRC)}
        done = subprocess.run([sys.executable, "-c", script, str(target)], env=environment, timeout=60)
        self.assertEqual(done.returncode, 9)
        (leftover,) = target.parent.iterdir()
        self.assertEqual(remove_stale_staging_files(self.wiki), 0, "too young to be sure")
        self.make(leftover)
        self.assertEqual(remove_stale_staging_files(self.wiki), 1)
        self.assertEqual(list(target.parent.iterdir()), [])

    def test_only_our_own_old_files_are_removed(self) -> None:
        stale = [self.wiki / ".a.md.abcd_123.tmp", self.wiki / "sub" / ".b.c.md.00000000.tmp"]
        kept = [
            self.wiki / name
            for name in (
                "a.md", "a.md.abcd_123.tmp", ".a.md.tmp", ".a.md.abcd_12.tmp", ".a.md.abcd_1234.tmp",
                ".upper.md.ABCD_123.tmp", ".a.txt.abcd_123.tmp", ".a.md.abcd_123.tmp.md", ".md.abcd_123.tmp",
                ".obsidian/.a.md.abcd_123.tmp",
            )
        ]
        for path in stale + kept:
            self.make(path)
        kept.append(self.make(self.wiki / ".new.md.abcd_123.tmp", hours=0.5))
        kept.append(self.make(self.wiki / ".future.md.abcd_123.tmp", hours=-48))
        (self.wiki / ".dir.md.abcd_123.tmp").mkdir()
        self.assertEqual(remove_stale_staging_files(self.wiki), 2)
        self.assertEqual([path for path in stale if path.exists()], [])
        self.assertEqual([path for path in kept if not path.exists()], [])
        self.assertTrue((self.wiki / ".dir.md.abcd_123.tmp").is_dir())

    def test_links_are_neither_followed_nor_removed(self) -> None:
        outside = self.make(self.base / "outside" / ".a.md.abcd_123.tmp")
        try:
            (self.wiki / "linked").symlink_to(outside.parent, target_is_directory=True)
            (self.wiki / ".b.md.abcd_123.tmp").symlink_to(outside)
        except OSError as error:
            self.skipTest(f"cannot create symlinks: {error}")
        self.assertEqual(remove_stale_staging_files(self.wiki), 0)
        self.assertTrue(outside.exists())
        self.assertTrue((self.wiki / ".b.md.abcd_123.tmp").is_symlink())

    def test_a_file_that_a_running_write_uses_is_kept_at_any_age(self) -> None:
        # The clock can jump by hours when a laptop wakes up in the middle of a write.
        target = self.wiki / "a.md"
        real_replace = os.replace
        removed = []

        def replace(source, destination):
            self.make(Path(source))
            removed.append(remove_stale_staging_files(self.wiki))
            real_replace(source, destination)

        with patch("kb_service.atomic_io.os.replace", side_effect=replace):
            atomic_write_text(target, "new")
        self.assertEqual(removed, [0])
        self.assertTrue(target.exists())

    def test_a_folder_that_cannot_be_cleaned_does_not_raise(self) -> None:
        leftover = self.make(self.wiki / ".a.md.abcd_123.tmp")
        with patch("kb_service.atomic_io.os.unlink", side_effect=PermissionError("read-only")):
            self.assertEqual(remove_stale_staging_files(self.wiki), 0)
        self.assertTrue(leftover.exists())
        self.assertEqual(remove_stale_staging_files(self.wiki / "gone"), 0)


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def _owner(path: Path) -> tuple[int, int]:
    info = path.stat()
    return info.st_uid, info.st_gid


@unittest.skipUnless(os.name == "posix", "POSIX modes and owners")
class PosixModeTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        # The staged file starts as 0600 and new folders follow the umask:
        # neither may show through in the result.
        self.addCleanup(os.umask, os.umask(0o077))
        self.wiki = Path(temporary.name) / "wiki"
        self.wiki.mkdir()
        self.wiki.chmod(0o755)

    def test_replacing_a_file_keeps_its_mode(self) -> None:
        target = self.wiki / "note.md"
        for mode in (0o644, 0o664, 0o600, 0o640, 0o444):
            with self.subTest(mode=oct(mode)):
                target.unlink(missing_ok=True)
                target.write_text("old", encoding="utf-8")
                target.chmod(mode)
                atomic_write_text(target, "new")
                self.assertEqual(target.read_text(encoding="utf-8"), "new")
                self.assertEqual(oct(_mode(target)), oct(mode))

    def test_new_files_and_folders_follow_the_parent_folder(self) -> None:
        # Never writable by everyone, always usable by the owner.
        cases = (
            (0o755, 0o755, 0o644),
            (0o775, 0o775, 0o664),
            (0o2775, 0o2775, 0o664),
            (0o700, 0o700, 0o600),
            (0o1777, 0o775, 0o664),
        )
        for parent_mode, folder_mode, file_mode in cases:
            with self.subTest(parent=oct(parent_mode)):
                parent = self.wiki / f"p{parent_mode:o}"
                parent.mkdir()
                parent.chmod(parent_mode)
                target = parent / "a" / "b" / "note.md"
                atomic_write_text(target, "new")
                self.assertEqual(oct(_mode(target)), oct(file_mode))
                self.assertEqual(oct(_mode(target.parent)), oct(folder_mode))
                self.assertEqual(oct(_mode(target.parent.parent)), oct(folder_mode))
                self.assertEqual(oct(_mode(parent)), oct(parent_mode))

    def test_refused_ownership_or_mode_change_does_not_fail_the_write(self) -> None:
        refused = PermissionError("operation not permitted")
        for name in ("fchown", "fchmod"):
            with self.subTest(refused=name), patch(f"kb_service.atomic_io.os.{name}", side_effect=refused):
                target = self.wiki / name / "note.md"
                atomic_write_text(target, "first")
                atomic_write_text(target, "second")
                self.assertEqual(target.read_text(encoding="utf-8"), "second")
                self.assertEqual(list(target.parent.iterdir()), [target])

    def test_unchanged_owner_is_not_set_again(self) -> None:
        # Docker Desktop records a chown as extra metadata on the host file.
        target = self.wiki / "sub" / "note.md"
        with patch("kb_service.atomic_io.os.fchown") as fchown:
            atomic_write_text(target, "first")
            atomic_write_text(target, "second")
        fchown.assert_not_called()

    def test_make_directories_reports_a_file_in_the_way(self) -> None:
        (self.wiki / "taken").write_text("x", encoding="utf-8")
        with self.assertRaises(FileExistsError):
            make_directories(self.wiki / "taken")


@unittest.skipUnless(os.name == "posix" and os.geteuid() == 0, "needs root, as in the service image")
class PosixOwnerTests(unittest.TestCase):
    """The container runs as root on a checkout that belongs to the host user."""

    USER = (1000, 1001)

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        Path(temporary.name).chmod(0o755)
        self.wiki = Path(temporary.name) / "wiki"
        self.wiki.mkdir(mode=0o755)
        os.chown(self.wiki, *self.USER)

    def _as_user(self, script: str, *args: object) -> str:
        return subprocess.run(
            [sys.executable, "-c", script, *map(str, args)],
            user=self.USER[0], group=self.USER[1], extra_groups=[],
            check=True, capture_output=True, text=True,
        ).stdout

    def test_replaced_file_keeps_its_owner(self) -> None:
        target = self.wiki / "note.md"
        target.write_text("old", encoding="utf-8")
        target.chmod(0o664)
        os.chown(target, 1234, 4321)
        atomic_write_text(target, "new")
        self.assertEqual(_owner(target), (1234, 4321))
        self.assertEqual(oct(_mode(target)), oct(0o664))

    def test_repository_owner_can_use_everything_the_service_created(self) -> None:
        target = self.wiki / "a" / "b" / "note.md"
        atomic_write_text(target, "from the service")
        for path in (target, target.parent, target.parent.parent):
            self.assertEqual(_owner(path), self.USER, path)
        out = self._as_user(
            "import pathlib, sys; p = pathlib.Path(sys.argv[1]); print(p.read_text());"
            "p.write_text('from the user'); (p.parent / 'mine.md').write_text('x'); p.unlink()",
            target,
        )
        self.assertEqual(out, "from the service\n")


if __name__ == "__main__":
    unittest.main()
