from __future__ import annotations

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
from kb_service.evidence import EvidenceInspector, read_head_commit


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
            side_effect=[completed, subprocess.TimeoutExpired("git", 60), completed],
        ) as run:
            with TemporaryDirectory() as tmpdir:
                inspector = EvidenceInspector(Path(tmpdir))  # ls-files, then status times out
                self.assertEqual(run.call_count, 2)
                self.assertNotEqual(inspector._git("log").returncode, 0)
                self.assertNotEqual(inspector._git("diff").returncode, 0)
        self.assertEqual(run.call_count, 2)


if __name__ == "__main__":
    unittest.main()
