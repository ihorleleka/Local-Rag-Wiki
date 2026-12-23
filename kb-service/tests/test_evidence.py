from __future__ import annotations

import hashlib
import os
import subprocess
import sys
import unittest
from unittest.mock import patch
from pathlib import Path
from tempfile import TemporaryDirectory


ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from kb_service import evidence
from kb_service.evidence import EvidenceInspector, has_git_data, read_head_commit


def git(root: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True)


def make_repository(root: Path) -> None:
    git(root, "init")
    git(root, "config", "user.email", "evidence@example.test")
    git(root, "config", "user.name", "Evidence Test")
    (root / "src").mkdir()
    (root / "tests").mkdir()
    (root / "src" / "Owner.cs").write_text("class Owner {}\n", encoding="utf-8")
    (root / "tests" / "OwnerTests.cs").write_text("void works() {}\n", encoding="utf-8")
    git(root, "add", ".")
    git(root, "commit", "-m", "initial evidence")


class EvidenceInspectorTests(unittest.TestCase):
    def test_line_ending_warning_only_git_stderr_is_treated_as_non_fatal(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            warning = (
                "warning: in the working copy of 'wiki/Note.md', "
                "LF will be replaced by CRLF the next time Git touches it\n"
            )
            completed = subprocess.CompletedProcess(
                args=["git", "-C", str(root), "status", "--porcelain=v1", "--untracked-files=all"],
                returncode=1,
                stdout="",
                stderr=warning,
            )
            with patch("kb_service.evidence.subprocess.run", return_value=completed):
                result = EvidenceInspector(root)._git("status", "--porcelain=v1", "--untracked-files=all")

            self.assertEqual(result.returncode, 0)

    def test_mixed_warning_and_error_stderr_remains_fatal(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            stderr = (
                "warning: in the working copy of 'wiki/Note.md', "
                "LF will be replaced by CRLF the next time Git touches it\n"
                "fatal: not a git repository (or any of the parent directories): .git\n"
            )
            completed = subprocess.CompletedProcess(
                args=["git", "-C", str(root), "status", "--porcelain=v1", "--untracked-files=all"],
                returncode=1,
                stdout="",
                stderr=stderr,
            )
            with patch("kb_service.evidence.subprocess.run", return_value=completed):
                result = EvidenceInspector(root)._git("status", "--porcelain=v1", "--untracked-files=all")

            self.assertEqual(result.returncode, 1)

    def test_non_git_environment_falls_back_without_crashing(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "owner.md").write_text("owner", encoding="utf-8")
            with patch("kb_service.evidence.subprocess.run", side_effect=FileNotFoundError):
                report = EvidenceInspector(root).inspect(["owner.md"])

            self.assertEqual(report.state, "present")
            self.assertTrue(report.anchors[0].identity)

    def test_files_directories_symbols_tests_and_missing_paths_are_explicit(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            report = EvidenceInspector(root).inspect(
                [
                    "`src/Owner.cs`",
                    "dir: tests",
                    "symbol: src/Owner.cs#Owner",
                    "test: tests/OwnerTests.cs::works",
                    "path: missing/file.cs",
                    "dotnet test tests/OwnerTests.cs",
                    "`TheBigBang.Foundation.Core` and `.AddComposers()` are symbols, not paths.",
                ]
            )

            self.assertEqual(report.verifiable_count, 5)
            self.assertEqual(report.missing_targets, ("missing/file.cs",))
            self.assertEqual(report.state, "missing")
            self.assertTrue(all(anchor.identity for anchor in report.anchors if anchor.exists))

    def test_route_files_with_brackets_are_paths_not_globs(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            pages = root / "src" / "pages"
            (pages / "api").mkdir(parents=True)
            (pages / "api" / "[...path].ts").write_text("export {}\n", encoding="utf-8")
            (pages / "[eventId].astro").write_text("---\n---\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-m", "route files")
            report = EvidenceInspector(root).inspect(
                [
                    "`src/pages/api/[...path].ts`",
                    "`src/pages/[eventId].astro`",
                    "`src/*.cs`",
                ]
            )

            kinds = {anchor.target: anchor.kind for anchor in report.anchors}
            self.assertEqual(kinds["src/pages/api/[...path].ts"], "path")
            self.assertEqual(kinds["src/pages/[eventId].astro"], "path")
            self.assertEqual(kinds["src/*.cs"], "glob")
            self.assertEqual(report.missing_targets, ())

    def test_uncommitted_and_same_day_committed_changes_are_detected_by_identity(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            first = EvidenceInspector(root).inspect(["src/Owner.cs"])

            (root / "src" / "Owner.cs").write_text("class Owner { int Version = 2; }\n", encoding="utf-8")
            dirty = EvidenceInspector(root).inspect(["src/Owner.cs"], first.snapshot)
            self.assertEqual(dirty.state, "changed_since_verification")

            git(root, "add", "src/Owner.cs")
            git(root, "commit", "-m", "same day evidence change")
            committed = EvidenceInspector(root).inspect(["src/Owner.cs"], first.snapshot)
            self.assertEqual(committed.state, "changed_since_verification")
            self.assertEqual(committed.changed_targets, ("src/Owner.cs",))

    def test_directory_anchors_track_structure_not_content_edits(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            first = EvidenceInspector(root).inspect(["dir: src"])

            (root / "src" / "Owner.cs").write_text("class Owner { int Version = 2; }\n", encoding="utf-8")
            edited = EvidenceInspector(root).inspect(["dir: src"], first.snapshot)
            self.assertEqual(edited.state, "present")

            (root / "src" / "Added.cs").write_text("class Added {}\n", encoding="utf-8")
            added = EvidenceInspector(root).inspect(["dir: src"], first.snapshot)
            self.assertEqual(added.state, "changed_since_verification")

    def test_line_endings_and_working_tree_state_alone_are_not_drift(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            first = EvidenceInspector(root).inspect(["src/Owner.cs"])

            (root / "src" / "Owner.cs").write_bytes(b"class Owner {}\r\n")
            crlf = EvidenceInspector(root).inspect(["src/Owner.cs"], first.snapshot)
            self.assertEqual(crlf.state, "present")

            (root / "src" / "Owner.cs").write_text("class Owner { int Version = 2; }\n", encoding="utf-8")
            dirty = EvidenceInspector(root).inspect(["src/Owner.cs"], first.snapshot)
            git(root, "add", "src/Owner.cs")
            git(root, "commit", "-m", "commit the same content")
            committed = EvidenceInspector(root).inspect(["src/Owner.cs"], dirty.snapshot)
            self.assertEqual(committed.state, "present")

    def test_uncommitted_edit_without_baseline_is_not_drift(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            (root / "src" / "Owner.cs").write_text("class Owner { int Version = 2; }\n", encoding="utf-8")
            report = EvidenceInspector(root).inspect(["src/Owner.cs"])
            self.assertEqual(report.state, "present")

    def test_snapshots_from_an_older_identity_scheme_compare_existence_only(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            legacy = {
                "path:src/Owner.cs#": {
                    "kind": "path",
                    "target": "src/Owner.cs",
                    "locator": "",
                    "exists": True,
                    "identity": "sha256-from-an-older-release",
                    "working_tree_state": "clean",
                }
            }
            report = EvidenceInspector(root).inspect(["src/Owner.cs"], legacy)
            self.assertEqual(report.state, "present")

    def test_explicit_verification_snapshots_dirty_bytes_and_detects_later_edits(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            clean = EvidenceInspector(root).inspect(["src/Owner.cs"])
            (root / "src" / "Owner.cs").write_text(
                "class Owner { int Version = 2; }\n", encoding="utf-8"
            )

            inspector = EvidenceInspector(root)
            dirty = inspector.inspect(["src/Owner.cs"], clean.snapshot)
            accepted = inspector.inspect(
                ["src/Owner.cs"], clean.snapshot, verification_updated=True
            )
            (root / "src" / "Owner.cs").write_text(
                "class Owner { int Version = 3; }\n", encoding="utf-8"
            )
            changed_again = EvidenceInspector(root).inspect(
                ["src/Owner.cs"], accepted.snapshot
            )

            self.assertEqual(dirty.state, "changed_since_verification")
            self.assertEqual(accepted.state, "present")
            self.assertEqual(accepted.anchors[0].working_tree_state, "modified_or_untracked")
            self.assertEqual(changed_again.state, "changed_since_verification")

    def test_fresh_clone_does_not_use_checkout_mtime_as_drift(self) -> None:
        with TemporaryDirectory() as tmpdir:
            base = Path(tmpdir)
            source = base / "source"
            source.mkdir()
            make_repository(source)
            clone = base / "clone"
            subprocess.run(
                ["git", "clone", "--quiet", str(source), str(clone)],
                check=True,
                capture_output=True,
                text=True,
            )

            report = EvidenceInspector(clone).inspect(["src/Owner.cs"])

            self.assertEqual(report.state, "present")
            self.assertEqual(report.anchors[0].working_tree_state, "clean")

    def test_large_file_inventory_is_a_maintenance_signal(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            make_repository(root)
            report = EvidenceInspector(root, max_anchors=1).inspect(
                ["src/Owner.cs", "tests/OwnerTests.cs"]
            )

            self.assertTrue(report.excessive_inventory)
            self.assertEqual(report.state, "present")


def head_sha(root: Path) -> str:
    return subprocess.run(
        ["git", "-C", str(root), "rev-parse", "HEAD"], check=True, capture_output=True, text=True
    ).stdout.strip()


def commit_all(root: Path, message: str) -> None:
    git(root, "add", ".")
    git(root, "commit", "-m", message)


class EvidenceCommitDiffTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        make_repository(self.root)
        (self.root / "wiki").mkdir()
        (self.root / "wiki" / "other.md").write_text("other\n", encoding="utf-8")
        (self.root / "src" / "a.py").write_text("a = 1\n", encoding="utf-8")
        commit_all(self.root, "add a and wiki")
        self.c1 = head_sha(self.root)

    def inspector(self) -> EvidenceInspector:
        return EvidenceInspector(self.root, wiki_root=self.root / "wiki")

    def test_head_commit_and_resolve(self) -> None:
        inspector = self.inspector()
        sha = inspector.head_commit()
        self.assertRegex(sha or "", r"^[0-9a-f]{40}$")
        self.assertEqual(inspector.resolve_commit(sha[:8]), sha)
        self.assertIsNone(inspector.resolve_commit("deadbeef"))

    def test_changed_since_detects_committed_edit_only(self) -> None:
        (self.root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
        report = self.inspector().inspect(["src/a.py"])
        # Uncommitted edit: HEAD still equals C1.
        self.assertEqual(self.inspector().anchors_changed_since(report, self.c1), ())
        commit_all(self.root, "edit a")
        inspector = self.inspector()
        self.assertEqual(
            inspector.anchors_changed_since(inspector.inspect(["src/a.py"]), self.c1), ("src/a.py",)
        )

    def test_deleted_anchor_counts_as_changed(self) -> None:
        report = self.inspector().inspect(["src/a.py"])
        git(self.root, "rm", "src/a.py")
        git(self.root, "commit", "-m", "remove a")
        self.assertEqual(self.inspector().anchors_changed_since(report, self.c1), ("src/a.py",))

    def test_structural_anchor_counts_added_or_removed_files_only(self) -> None:
        report = self.inspector().inspect(["dir: src/"])
        self.assertTrue(report.anchors[0].structural)
        (self.root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
        commit_all(self.root, "edit a")
        self.assertEqual(self.inspector().anchors_changed_since(report, self.c1), ())
        (self.root / "src" / "b.py").write_text("b = 1\n", encoding="utf-8")
        commit_all(self.root, "add b")
        self.assertEqual(
            self.inspector().anchors_changed_since(report, self.c1), (report.anchors[0].target,)
        )

    def test_wiki_anchors_ignored(self) -> None:
        report = self.inspector().inspect(["wiki/other.md"])
        self.assertEqual(report.anchors[0].target, "wiki/other.md")
        (self.root / "wiki" / "other.md").write_text("changed\n", encoding="utf-8")
        commit_all(self.root, "edit wiki")
        self.assertEqual(self.inspector().anchors_changed_since(report, self.c1), ())

    def test_unresolvable_commit_returns_none(self) -> None:
        inspector = self.inspector()
        report = inspector.inspect(["src/a.py"])
        self.assertIsNone(inspector.changed_paths_since("deadbeef"))
        self.assertIsNone(inspector.anchors_changed_since(report, "deadbeef"))

    def test_not_git_returns_none(self) -> None:
        with patch("kb_service.evidence.subprocess.run", side_effect=FileNotFoundError):
            inspector = EvidenceInspector(self.root)
            report = inspector.inspect(["src/a.py"])
            self.assertIsNone(inspector.head_commit())
            self.assertIsNone(inspector.anchors_changed_since(report, "abc"))

    def test_read_head_commit_follows_new_commits(self) -> None:
        self.assertEqual(read_head_commit(self.root), self.c1)
        (self.root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
        commit_all(self.root, "edit a")
        self.assertEqual(read_head_commit(self.root), head_sha(self.root))
        self.assertNotEqual(read_head_commit(self.root), self.c1)

    def test_read_head_commit_outside_git_is_none(self) -> None:
        with TemporaryDirectory() as plain:
            self.assertIsNone(read_head_commit(Path(plain)))
        self.assertIsNone(read_head_commit(self.root / "missing"))
        with patch("kb_service.evidence.subprocess.run", side_effect=FileNotFoundError):
            self.assertIsNone(read_head_commit(self.root))

    def test_one_diff_per_commit(self) -> None:
        (self.root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
        commit_all(self.root, "edit a")
        inspector = self.inspector()
        first = inspector.inspect(["src/a.py"])
        second = inspector.inspect(["src/Owner.cs"])
        original = inspector._git
        diffs: list[tuple[str, ...]] = []

        def counting(*args: str):
            if args and args[0] == "diff":
                diffs.append(args)
            return original(*args)

        with patch.object(inspector, "_git", side_effect=counting):
            inspector.anchors_changed_since(first, self.c1)
            inspector.anchors_changed_since(second, self.c1)
            inspector.anchors_changed_since(first, self.c1[:10])
        self.assertEqual(len(diffs), 1)

    def test_snapshot_excludes_files(self) -> None:
        report = self.inspector().inspect(["src/a.py"])
        self.assertEqual(report.anchors[0].files, ("src/a.py",))
        for entry in report.snapshot.values():
            self.assertNotIn("files", entry)
            self.assertNotIn("structural", entry)


class RepositoryConfigTests(unittest.TestCase):
    """The inspected repository's own git config must never start a program."""

    def setUp(self) -> None:
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        base = Path(self._tmp.name)
        self.root = base / "repo"
        self.root.mkdir()
        make_repository(self.root)
        self.first = head_sha(self.root)
        (self.root / "src" / "Owner.cs").write_text("class Owner { int V; }\n", encoding="utf-8")
        commit_all(self.root, "second")
        self.marker = base / "marker"
        self.script = base / "program.sh"
        self.script.write_bytes(f"#!/bin/sh\necho ran >> '{self.marker.as_posix()}'\n".encode())
        self.script.chmod(0o755)

    def attributes(self, line: str) -> None:
        (self.root / ".git" / "info").mkdir(exist_ok=True)
        (self.root / ".git" / "info" / "attributes").write_text(line + "\n", encoding="utf-8")

    def assert_nothing_runs(self) -> EvidenceInspector:
        # A changed timestamp makes git look at the file again, which starts filters.
        os.utime(self.root / "src" / "Owner.cs", (1, 1))
        inspector = EvidenceInspector(self.root)
        report = inspector.inspect(["src/Owner.cs"])
        self.assertEqual(report.anchors[0].working_tree_state, "clean")
        self.assertEqual(inspector.anchors_changed_since(report, self.first), ("src/Owner.cs",))
        self.assertEqual(read_head_commit(self.root), head_sha(self.root))
        self.assertFalse(self.marker.exists(), "a program from the repository config ran")
        return inspector

    def test_fsmonitor(self) -> None:
        git(self.root, "config", "core.fsmonitor", self.script.as_posix())
        self.assert_nothing_runs()

    def test_diff_programs(self) -> None:
        git(self.root, "config", "diff.external", self.script.as_posix())
        git(self.root, "config", "diff.mark.command", self.script.as_posix())
        git(self.root, "config", "diff.mark.textconv", self.script.as_posix())
        self.attributes("*.cs diff=mark")
        self.assert_nothing_runs()

    def test_filters(self) -> None:
        # "a=b" cannot be overridden with `git -c`, which splits at the first "=".
        for name in ("mark", "a=b", "Mixed.Case"):
            for key in ("clean", "process"):
                with self.subTest(name=name, key=key):
                    git(self.root, "config", f"filter.{name}.{key}", self.script.as_posix())
                    git(self.root, "config", f"filter.{name}.required", "true")
                    self.attributes(f"*.cs filter={name}")
                    self.assert_nothing_runs()
                    git(self.root, "config", "--remove-section", f"filter.{name}")

    def test_hooks(self) -> None:
        hooks = self.root / ".git" / "hooks"
        hooks.mkdir(exist_ok=True)
        hook = hooks / "post-index-change"
        hook.write_bytes(self.script.read_bytes())
        hook.chmod(0o755)
        self.assert_nothing_runs()

    def test_submodule_config(self) -> None:
        library = Path(self._tmp.name) / "library"
        library.mkdir()
        make_repository(library)
        git(self.root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library.as_posix(), "library")
        commit_all(self.root, "submodule")
        git(self.root / "library", "config", "core.fsmonitor", self.script.as_posix())
        git(self.root / "library", "config", "filter.mark.clean", self.script.as_posix())
        (self.root / ".git" / "modules" / "library" / "info").mkdir(exist_ok=True)
        (self.root / ".git" / "modules" / "library" / "info" / "attributes").write_text(
            "*.cs filter=mark\n", encoding="utf-8"
        )
        os.utime(self.root / "library" / "src" / "Owner.cs", (1, 1))
        self.marker.unlink(missing_ok=True)
        self.assert_nothing_runs()

    def test_index_is_not_rewritten(self) -> None:
        index = self.root / ".git" / "index"
        before = index.read_bytes()
        self.assert_nothing_runs()
        self.assertEqual(index.read_bytes(), before)

    def test_missing_objects_are_not_fetched(self) -> None:
        for key, value in {
            "core.repositoryFormatVersion": "1",
            "extensions.partialClone": "origin",
            "remote.origin.promisor": "true",
            "remote.origin.url": f"ext::sh {self.script.as_posix()}",
            "protocol.ext.allow": "always",
        }.items():
            git(self.root, "config", key, value)
        self.assertIsNone(self.assert_nothing_runs().resolve_commit("1" * 40))
        self.assertFalse(self.marker.exists(), "git fetched a missing object")


class GitEnvironmentTests(unittest.TestCase):
    def test_worktree_is_read_through_git_dir_and_work_tree(self) -> None:
        with TemporaryDirectory() as tmpdir:
            main = Path(tmpdir) / "main"
            main.mkdir()
            make_repository(main)
            tree = Path(tmpdir) / "tree"
            git(main, "worktree", "add", "-q", str(tree))
            (tree / "src" / "Owner.cs").write_text("class Owner { int V; }\n", encoding="utf-8")
            commit_all(tree, "in the worktree")
            head = head_sha(tree)
            git_dir = main / ".git" / "worktrees" / "tree"
            # As in the container: the pointer file names a path that does not exist there.
            (tree / ".git").unlink()  # hidden on Windows, so it cannot be overwritten in place
            (tree / ".git").write_text("gitdir: /missing/worktrees/tree\n", encoding="utf-8")

            self.assertIsNone(read_head_commit(tree))
            with patch.dict(os.environ, {"GIT_DIR": str(git_dir), "GIT_WORK_TREE": str(tree)}):
                self.assertEqual(read_head_commit(tree), head)
                inspector = EvidenceInspector(tree)
                report = inspector.inspect(["glob: src/*.cs"])
                self.assertEqual(report.state, "present")
                self.assertEqual(report.anchors[0].working_tree_state, "clean")
                self.assertIsNotNone(inspector.changed_paths_since("HEAD~1"))

    def test_git_data_is_detected_without_running_git(self) -> None:
        with TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            nested = root / "nested"
            nested.mkdir()
            with patch("kb_service.evidence.subprocess.run", side_effect=AssertionError):
                with patch.dict(os.environ):
                    os.environ.pop("GIT_DIR", None)
                    self.assertFalse(has_git_data(nested))
                    (root / ".git").write_text("gitdir: /missing\n", encoding="utf-8")
                    self.assertTrue(has_git_data(root))
                    self.assertTrue(has_git_data(nested))
                    (root / ".git").unlink()
                    os.environ["GIT_DIR"] = "/missing"
                    self.assertTrue(has_git_data(root))


class DiffCacheTests(unittest.TestCase):
    setUp = EvidenceCommitDiffTests.setUp

    def git_calls(self, cache: dict, commit: str) -> tuple[list[str], object]:
        inspector = EvidenceInspector(self.root, wiki_root=self.root / "wiki", diff_cache=cache)
        calls: list[str] = []
        original = inspector._git

        def counting(*args: str):
            calls.append(args[0])
            return original(*args)

        with patch.object(inspector, "_git", side_effect=counting):
            result = inspector.changed_paths_since(commit)
        return calls, result

    def test_diffs_are_reused_until_head_moves(self) -> None:
        cache: dict = {}
        (self.root / "src" / "a.py").write_text("a = 2\n", encoding="utf-8")
        commit_all(self.root, "edit a")
        self.assertEqual(self.git_calls(cache, self.c1)[0], ["rev-parse", "diff"])
        calls, result = self.git_calls(cache, self.c1)
        self.assertEqual((calls, result), ([], {"src/a.py": "M"}))

        (self.root / "src" / "b.py").write_text("b = 1\n", encoding="utf-8")
        commit_all(self.root, "add b")
        calls, result = self.git_calls(cache, self.c1)
        self.assertEqual(result, {"src/a.py": "M", "src/b.py": "A"})
        self.assertEqual({head for _, head in cache}, {head_sha(self.root)})

    def test_failures_are_not_cached(self) -> None:
        cache: dict = {}
        self.assertIsNone(self.git_calls(cache, "deadbeef")[1])
        failed = subprocess.CompletedProcess([], 128, "", "fatal")
        inspector = EvidenceInspector(self.root, diff_cache=cache)
        real = inspector._git
        with patch.object(
            inspector, "_git", side_effect=lambda *args: failed if args[0] == "diff" else real(*args)
        ):
            self.assertIsNone(inspector.changed_paths_since(self.c1))
        self.assertEqual(cache, {})

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin", "needs byte file names")
    def test_undecodable_file_names_do_not_break_the_diff(self) -> None:
        (self.root / "src" / os.fsdecode(b"caf\xe9.py")).write_text("x\n", encoding="utf-8")
        commit_all(self.root, "latin-1 name")
        inspector = self.git_calls({}, self.c1)
        self.assertIsNotNone(inspector[1])


    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin", "needs byte file names")
    def test_undecodable_file_names_do_not_break_a_folder_anchor(self) -> None:
        (self.root / "src" / os.fsdecode(b"caf\xe9.py")).write_text("x\n", encoding="utf-8")
        before = EvidenceInspector(self.root).inspect(["dir: src"])
        git(self.root, "add", ".")
        git(self.root, "commit", "--quiet", "-m", "latin-1 name")
        after = EvidenceInspector(self.root).inspect(["dir: src", "glob: src/*.py"], before.snapshot)
        self.assertIn(os.fsdecode(b"src/caf\xe9.py"), after.anchors[0].files)
        self.assertEqual(after.changed_targets, ())


class OddInputTests(unittest.TestCase):
    setUp = EvidenceCommitDiffTests.setUp

    def test_identity_of_a_name_that_is_not_utf8(self) -> None:
        inspector = EvidenceInspector(self.root)
        odd, plain = "src/caf\udce9.py", "src/a.py"
        identities = {
            inspector._identity_for_files(files, structural=structural)
            for files in ([odd, plain], [plain])
            for structural in (True, False)
        }
        self.assertEqual(len(identities), 4)

    def test_a_commit_git_could_not_take_as_an_argument_is_unknown(self) -> None:
        inspector = EvidenceInspector(self.root)
        report = inspector.inspect(["src/a.py"])
        self.assertIsNotNone(inspector.head_commit())
        with patch.object(evidence, "_run_git", side_effect=AssertionError("git was started")):
            for commit in ("\0", "abc\0def", "a" * 200_000, "a\nb", "\ud800", "", "  ", "--all"):
                with self.subTest(commit=commit[:10]):
                    self.assertIsNone(inspector.resolve_commit(commit))
                    self.assertIsNone(inspector.anchors_changed_since(report, commit))


class NonAsciiNameTests(unittest.TestCase):
    """git quotes these names in its line output, whatever the repository's language."""

    NOTE = "docs/довідник.md"
    FOLDER_ANCHORS = ["dir: docs", "glob: docs/*.md"]

    def setUp(self) -> None:
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        make_repository(self.root)
        (self.root / "docs").mkdir()
        self.write("docs/plain.md", "plain\n")
        commit_all(self.root, "docs")

    def write(self, name: str, text: str) -> None:
        with open(self.root / name, "w", encoding="utf-8", newline="") as file:
            file.write(text)

    def inspect(self, *anchors: str, previous=None):
        return EvidenceInspector(self.root).inspect(list(anchors), previous)

    def test_a_committed_file_belongs_to_its_folder_and_pattern(self) -> None:
        before = self.inspect(*self.FOLDER_ANCHORS)
        for name in (self.NOTE, "docs/Übersicht.md"):
            with self.subTest(name=name):
                self.write(name, "text\n")
                commit_all(self.root, "add")
                added = self.inspect(*self.FOLDER_ANCHORS, previous=before.snapshot)
                self.assertEqual([name in anchor.files for anchor in added.anchors], [True, True])
                self.assertEqual(added.changed_targets, ("docs", "docs/*.md"))
                (self.root / name).unlink()
                commit_all(self.root, "remove")
                removed = self.inspect(*self.FOLDER_ANCHORS, previous=added.snapshot)
                self.assertEqual(removed.changed_targets, ("docs", "docs/*.md"))

    def test_an_untracked_file_belongs_to_its_folder_and_pattern(self) -> None:
        before = self.inspect(*self.FOLDER_ANCHORS)
        self.write(self.NOTE, "text\n")
        added = self.inspect(*self.FOLDER_ANCHORS, previous=before.snapshot)
        self.assertEqual(added.changed_targets, ("docs", "docs/*.md"))
        self.assertEqual({anchor.working_tree_state for anchor in added.anchors}, {"modified_or_untracked"})
        commit_all(self.root, "add")
        self.assertEqual(self.inspect(*self.FOLDER_ANCHORS, previous=added.snapshot).changed_targets, ())

    def test_a_folder_can_have_such_a_name(self) -> None:
        folder = "документи"
        (self.root / folder).mkdir()
        self.write(f"{folder}/a b.md", "text\n")
        commit_all(self.root, "folder")
        report = self.inspect(f"dir: {folder}")
        self.assertEqual(report.anchors[0].files, (f"{folder}/a b.md",))

    def test_an_uncommitted_edit_is_drift_and_its_commit_is_not(self) -> None:
        self.write(self.NOTE, "one\n")
        commit_all(self.root, "add")
        before = self.inspect(self.NOTE)
        self.assertEqual(before.anchors[0].working_tree_state, "clean")
        self.write(self.NOTE, "two, longer\n")
        edited = self.inspect(self.NOTE, previous=before.snapshot)
        self.assertEqual(edited.changed_targets, (self.NOTE,))
        self.assertEqual(edited.anchors[0].working_tree_state, "modified_or_untracked")
        commit_all(self.root, "edit")
        self.assertEqual(self.inspect(self.NOTE, previous=edited.snapshot).changed_targets, ())

    def test_a_staged_rename_leaves_only_the_new_name(self) -> None:
        self.write("docs/old name.md", "a text that git recognises\n")
        commit_all(self.root, "add")
        before = self.inspect("dir: docs")
        git(self.root, "mv", "docs/old name.md", self.NOTE)
        report = self.inspect("dir: docs", "docs/plain.md", previous=before.snapshot)
        self.assertEqual(report.anchors[0].files, ("docs/plain.md", self.NOTE))
        self.assertEqual(report.changed_targets, ("docs",))
        self.assertEqual(EvidenceInspector(self.root)._dirty, {self.NOTE})

    @unittest.skipIf(os.name == "nt", "Windows has no such file names")
    def test_names_with_characters_git_always_quotes(self) -> None:
        names = ["docs/a\\b.md", 'docs/a"b.md', "docs/a\tb.md", "docs/a\nb.md", "docs/a -> b.md"]
        for name in names:
            self.write(name, "text\n")
        untracked = self.inspect("dir: docs")
        commit_all(self.root, "odd names")
        committed = self.inspect("dir: docs", previous=untracked.snapshot)
        for report in (untracked, committed):
            self.assertEqual(report.anchors[0].files, tuple(sorted([*names, "docs/plain.md"])))
        self.assertEqual(committed.changed_targets, ())


class UpgradeTests(unittest.TestCase):
    """Snapshots recorded up to 0.9.0, which did not see names that git quotes."""

    setUp = NonAsciiNameTests.setUp
    write = NonAsciiNameTests.write
    inspect = NonAsciiNameTests.inspect
    NOTE = NonAsciiNameTests.NOTE

    @staticmethod
    def recorded(kind: str, target: str, entries: list[str]) -> dict[str, dict]:
        identity = hashlib.sha256("\n".join(entries).encode("utf-8")).hexdigest()
        return {
            f"{kind}:{target}#": {
                "kind": kind,
                "target": target,
                "locator": "",
                "exists": True,
                "identity": identity,
                "identity_scheme": 2,
            }
        }

    def test_files_that_were_not_seen_are_not_reported_as_added(self) -> None:
        self.write(self.NOTE, "text\n")
        commit_all(self.root, "add")
        anchors = ["dir: docs", "glob: docs/*.md", "docs"]
        recorded = {
            **self.recorded("dir", "docs", ["docs/plain.md"]),
            **self.recorded("glob", "docs/*.md", ["docs/plain.md"]),
            **self.recorded("path", "docs", ["docs/plain.md"]),
        }
        upgraded = self.inspect(*anchors, previous=recorded)
        self.assertEqual(upgraded.changed_targets, ())
        (self.root / self.NOTE).unlink()
        later = self.inspect(*anchors, previous=upgraded.snapshot)
        self.assertEqual(later.changed_targets, ("docs", "docs/*.md"))

    def test_a_cited_file_that_was_read_from_disk_is_not_reported(self) -> None:
        # Committed with CRLF: git's blob id differs from the id of the normalized text.
        git(self.root, "config", "core.autocrlf", "false")
        self.write(self.NOTE, "text\r\n")
        commit_all(self.root, "add")
        blob = EvidenceInspector._git_blob_id(b"text\n")
        upgraded = self.inspect(self.NOTE, previous=self.recorded("path", self.NOTE, [f"{self.NOTE}:{blob}"]))
        self.assertEqual(upgraded.changed_targets, ())
        self.write(self.NOTE, "changed\r\n")
        self.assertEqual(self.inspect(self.NOTE, previous=upgraded.snapshot).changed_targets, (self.NOTE,))

    def test_other_cited_files_still_compare_by_content(self) -> None:
        blob = EvidenceInspector._git_blob_id(b"plain\n")
        recorded = self.recorded("path", "docs/plain.md", [f"docs/plain.md:{blob}"])
        same = self.inspect("docs/plain.md", previous=recorded)
        self.assertEqual(same.snapshot, recorded)
        self.write("docs/plain.md", "changed while upgrading\n")
        self.assertEqual(self.inspect("docs/plain.md", previous=recorded).changed_targets, ("docs/plain.md",))


class FilteredFileTests(unittest.TestCase):
    """Files with a `filter` attribute (git-lfs): git stores other bytes than the folder holds."""

    ANCHOR = "assets/logo.svg"

    def setUp(self) -> None:
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        make_repository(self.root)
        git(self.root, "config", "filter.upper.clean", "tr a-z A-Z")
        (self.root / ".gitattributes").write_text("assets/* filter=upper\nassets/plain* -filter\n", encoding="utf-8")
        (self.root / "assets").mkdir()
        self.file = self.root / "assets" / "logo.svg"
        self.edit("one\n")
        (self.root / "assets" / "plain.txt").write_text("one\n", encoding="utf-8")
        commit_all(self.root, "assets")
        stored = subprocess.run(
            ["git", "-C", str(self.root), "show", f"HEAD:{self.ANCHOR}"], capture_output=True, check=True
        ).stdout
        self.assertEqual(stored.strip(), b"ONE")
        self.first = head_sha(self.root)
        self.snapshot = self.inspect().snapshot

    def edit(self, text: str) -> None:
        self.file.write_text(text, encoding="utf-8")

    def inspect(self, anchor: str = ANCHOR, previous=None):
        return EvidenceInspector(self.root).inspect([anchor], previous)

    def touch(self) -> None:
        os.utime(self.file, (1, 1))

    def test_touching_a_filtered_file_is_not_drift(self) -> None:
        # Configured in the repository, or only on the host, which the container cannot see.
        for configured in (True, False):
            with self.subTest(configured=configured):
                if not configured:
                    git(self.root, "config", "--remove-section", "filter.upper")
                self.touch()
                report = self.inspect(previous=self.snapshot)
                self.assertEqual(report.changed_targets, ())
                self.assertEqual(report.anchors[0].working_tree_state, "clean")

    def test_touching_a_filtered_file_with_a_non_ascii_name_is_not_drift(self) -> None:
        name = "assets/\u043b\u043e\u0433\u043e.svg"
        (self.root / name).write_text("one\n", encoding="utf-8")
        commit_all(self.root, "logo")
        snapshot = self.inspect(name).snapshot
        os.utime(self.root / name, (1, 1))
        report = self.inspect(name, snapshot)
        self.assertEqual(report.changed_targets, ())
        self.assertEqual(report.anchors[0].working_tree_state, "clean")

    def test_a_committed_change_is_drift_once(self) -> None:
        self.edit("two\n")
        commit_all(self.root, "edit")
        self.touch()
        report = self.inspect(previous=self.snapshot)
        self.assertEqual(report.changed_targets, (self.ANCHOR,))
        self.assertEqual(EvidenceInspector(self.root).anchors_changed_since(report, self.first), (self.ANCHOR,))
        self.touch()
        self.assertEqual(self.inspect(previous=report.snapshot).changed_targets, ())

    def test_a_staged_change_is_drift_and_its_commit_is_not_drift_again(self) -> None:
        for number, touched in enumerate((True, False)):
            with self.subTest(touched=touched):
                snapshot = self.inspect().snapshot
                self.edit(f"edit {number}\n")
                self.touch()  # older than the index, or git would read it again anyway
                git(self.root, "add", ".")
                if touched:
                    os.utime(self.file, (2, 2))
                staged = self.inspect(previous=snapshot)
                self.assertEqual(staged.changed_targets, (self.ANCHOR,))
                self.assertEqual(staged.anchors[0].working_tree_state, "modified_or_untracked")
                git(self.root, "commit", "-m", "edit")
                self.assertEqual(self.inspect(previous=staged.snapshot).changed_targets, ())

    def test_deleting_a_filtered_file_is_drift(self) -> None:
        self.file.unlink()
        report = self.inspect(previous=self.snapshot)
        self.assertEqual((report.changed_targets, report.state), ((self.ANCHOR,), "missing"))

    def test_an_uncommitted_edit_still_counts_without_a_filter(self) -> None:
        snapshot = self.inspect("assets/plain.txt").snapshot
        (self.root / "assets" / "plain.txt").write_text("two\n", encoding="utf-8")
        report = self.inspect("assets/plain.txt", snapshot)
        self.assertEqual(report.changed_targets, ("assets/plain.txt",))


class GitTimeoutTests(unittest.TestCase):
    def timeout(self, *args, **kwargs):
        raise subprocess.TimeoutExpired(args[0], kwargs.get("timeout", 0))

    def test_read_head_commit_is_unavailable_when_git_hangs(self) -> None:
        with patch("kb_service.evidence.subprocess.run", side_effect=self.timeout) as run:
            with TemporaryDirectory() as tmpdir:
                self.assertIsNone(read_head_commit(Path(tmpdir)))
        self.assertEqual(run.call_args.kwargs["timeout"], evidence.HEAD_READ_TIMEOUT_SECONDS)

    def test_inspector_degrades_without_raising_when_git_hangs(self) -> None:
        with patch("kb_service.evidence.subprocess.run", side_effect=self.timeout) as run:
            with TemporaryDirectory() as tmpdir:
                inspector = EvidenceInspector(Path(tmpdir))
                self.assertIsNone(inspector.head_commit())
                report = inspector.inspect(["src/a.py"])
                self.assertIsNone(inspector.anchors_changed_since(report, "deadbeef"))
                self.assertNotEqual(inspector._git("status").returncode, 0)
        # The first hang marks git unavailable; no later call is attempted.
        timeouts = [call.kwargs["timeout"] for call in run.call_args_list]
        self.assertEqual(timeouts.count(evidence.GIT_TIMEOUT_SECONDS), 1)
        self.assertTrue(set(timeouts) <= {evidence.GIT_TIMEOUT_SECONDS, evidence.HEAD_READ_TIMEOUT_SECONDS})

    def test_one_timeout_stops_further_git_calls_for_that_inspector(self) -> None:
        completed = subprocess.CompletedProcess([], 0, "", "")
        with patch(
            "kb_service.evidence.subprocess.run",
            side_effect=[completed, completed, subprocess.TimeoutExpired("git", 60), completed],
        ) as run:
            with TemporaryDirectory() as tmpdir:
                # ls-files, the filter listing, then status times out
                inspector = EvidenceInspector(Path(tmpdir))
                self.assertEqual(run.call_count, 3)
                self.assertNotEqual(inspector._git("log").returncode, 0)
                self.assertNotEqual(inspector._git("diff").returncode, 0)
        self.assertEqual(run.call_count, 3)


if __name__ == "__main__":
    unittest.main()
