from __future__ import annotations

import fnmatch
import hashlib
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any


BACKTICK_PATTERN = re.compile(r"`([^`]+)`")
EXPLICIT_PATTERN = re.compile(r"^(path|dir|glob|symbol|test|generated):\s*(.+)$", re.IGNORECASE)
COMMAND_PREFIXES = ("dotnet ", "npm ", "node ", "python ", "docker ", "aspire ", "git ")
LINE_ENDING_WARNING_MARKERS = (
    "lf will be replaced by crlf",
    "crlf will be replaced by lf",
)
# Version of the anchor identity format. Snapshots recorded under another scheme
# are compared by existence only, so an upgrade does not flag every anchor.
IDENTITY_SCHEME = 3
# Scheme 2 did not see files whose names git quotes. Anchors that this cannot have
# affected keep its number, so that an upgrade does not hide a change to them.
_UNAFFECTED_IDENTITY_SCHEME = 2
_QUOTED_BY_GIT = re.compile(r'[^ -~]|["\\]')
KNOWN_FILE_SUFFIXES = {
    ".cs", ".csproj", ".config", ".css", ".html", ".js", ".json", ".jsonc",
    ".md", ".mjs", ".props", ".ps1", ".py", ".razor", ".sh", ".sln", ".slnx",
    ".targets", ".toml", ".ts", ".tsx", ".vue", ".xml", ".yaml", ".yml",
}


@dataclass(frozen=True)
class EvidenceAnchor:
    raw: str
    kind: str
    target: str
    locator: str
    exists: bool
    identity: str
    working_tree_state: str
    # Repository-relative files backing the anchor; deliberately not part of snapshot().
    files: tuple[str, ...] = ()
    structural: bool = False

    @property
    def identity_scheme(self) -> int:
        """Depends on the anchor alone, not on the files a folder holds today.

        Otherwise the first such file added to a folder would change the scheme
        and go unnoticed.
        """
        if self.structural or _QUOTED_BY_GIT.search(self.target):
            return IDENTITY_SCHEME
        return _UNAFFECTED_IDENTITY_SCHEME

    def snapshot(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "target": self.target,
            "locator": self.locator,
            "exists": self.exists,
            "identity": self.identity,
            "working_tree_state": self.working_tree_state,
        }


@dataclass(frozen=True)
class EvidenceReport:
    declared_count: int
    anchors: tuple[EvidenceAnchor, ...]
    changed_targets: tuple[str, ...] = ()
    max_anchors: int = 12

    @property
    def missing_targets(self) -> tuple[str, ...]:
        return tuple(anchor.target for anchor in self.anchors if not anchor.exists)

    @property
    def verifiable_count(self) -> int:
        return len(self.anchors)

    @property
    def excessive_inventory(self) -> bool:
        return self.verifiable_count > self.max_anchors

    @property
    def state(self) -> str:
        if self.missing_targets:
            return "missing"
        if self.changed_targets:
            return "changed_since_verification"
        return "present" if self.declared_count else "missing"

    @property
    def snapshot(self) -> dict[str, dict[str, Any]]:
        """Stable per-anchor state used to detect evidence drift between indexings.

        The transient working-tree state is excluded: staging or committing an
        unchanged file must not register as a change.
        """
        return {
            f"{anchor.kind}:{anchor.target}#{anchor.locator}": {
                **{key: value for key, value in anchor.snapshot().items() if key != "working_tree_state"},
                "identity_scheme": anchor.identity_scheme,
            }
            for anchor in self.anchors
        }

    def summary(self) -> dict[str, Any]:
        return {
            "declared_count": self.declared_count,
            "verifiable_count": self.verifiable_count,
            "missing_count": len(self.missing_targets),
            "changed_count": len(self.changed_targets),
            "excessive_inventory": self.excessive_inventory,
        }


def _anchor_changed(previous: dict[str, Any], current: dict[str, Any]) -> bool:
    if previous.get("exists") != current.get("exists"):
        return True
    if previous.get("identity_scheme") != current.get("identity_scheme"):
        # Recorded under an older identity format: existence is all that compares.
        return False
    return previous.get("identity") != current.get("identity")


def declared_evidence_report(items: list[str], max_anchors: int = 12) -> EvidenceReport:
    """Fallback for packet-only compilation where repository inspection was not requested."""
    return EvidenceReport(declared_count=len(items), anchors=(), max_anchors=max_anchors)


HEAD_READ_TIMEOUT_SECONDS = 10
GIT_TIMEOUT_SECONDS = 60
# Far above any commit id or usual branch name, far below what a process argument may hold.
MAX_COMMIT_LENGTH = 256
# git runs here on a repository whose own config may name programs to start.
# `status` and `ls-files` start core.fsmonitor; a `status` that rewrites the index
# starts the post-index-change hook. Filters are listed and blanked per inspector.
_GIT_OPTIONS = ("--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null")
# A missing object in a partial clone would be fetched through a configured transport.
_GIT_ENVIRONMENT = {"GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "none"}
_FILTER_OVERRIDES = {"clean": "", "smudge": "", "process": "", "required": "false"}


def _run_git(
    repository_root: Path,
    *args: str,
    timeout: int,
    config: tuple[tuple[str, str], ...] = (),
    stdin: str = "",
) -> subprocess.CompletedProcess[str]:
    """Run git without starting anything the repository configures.

    GIT_DIR and GIT_WORK_TREE from the environment apply, so a worktree whose
    `.git` file points outside the container stays readable.
    """
    environment = {**os.environ, **_GIT_ENVIRONMENT}
    if config:
        # Not `-c`: it splits at the first "=", which a filter name may contain.
        first = int(environment.get("GIT_CONFIG_COUNT") or 0)
        environment["GIT_CONFIG_COUNT"] = str(first + len(config))
        for number, (key, value) in enumerate(config, start=first):
            environment[f"GIT_CONFIG_KEY_{number}"] = key
            environment[f"GIT_CONFIG_VALUE_{number}"] = value
    return subprocess.run(
        ["git", *_GIT_OPTIONS, "-C", str(repository_root), *args],
        check=False,
        capture_output=True,
        input=stdin,
        text=True,
        encoding="utf-8",
        # File names are bytes to git; one odd name must not fail the whole call.
        errors="surrogateescape",
        env=environment,
        timeout=timeout,
    )


def has_git_data(repository_root: Path) -> bool:
    """Whether git data is meant to be here, readable or not (a broken worktree pointer counts)."""
    if os.environ.get("GIT_DIR"):
        return True
    root = Path(os.path.abspath(repository_root))
    return any(os.path.lexists(folder / ".git") for folder in (root, *root.parents))


def read_head_commit(repository_root: Path) -> str | None:
    """HEAD's sha with one `git rev-parse`; None outside a git checkout, without git, or if git hangs."""
    try:
        result = _run_git(
            repository_root,
            "rev-parse",
            "--verify",
            "--quiet",
            "HEAD^{commit}",
            timeout=HEAD_READ_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    sha = result.stdout.strip()
    return sha if result.returncode == 0 and sha else None


class EvidenceInspector:
    def __init__(
        self,
        repository_root: Path,
        max_anchors: int = 12,
        wiki_root: Path | None = None,
        diff_cache: dict[tuple[str, str], dict[str, str]] | None = None,
    ) -> None:
        self.repository_root = repository_root.resolve()
        self.wiki_root = wiki_root.resolve() if wiki_root else None
        self.max_anchors = max_anchors
        self._git_timed_out = False
        self._git_config: tuple[tuple[str, str], ...] = ()
        # Tracked files that git reports as changed and that have a `filter` attribute.
        self._filtered: set[str] = set()
        self._tracked = self._tracked_blobs()
        self._dirty = self._dirty_paths()
        self._diffs: dict[str, dict[str, str] | None] = {}
        # Shared between passes: {(full commit, HEAD): changed paths}.
        self._diff_cache = diff_cache if diff_cache is not None else {}
        self._head: tuple[str | None] | None = None
        self._resolved: dict[str, str | None] = {}

    def _git(self, *args: str, stdin: str = "") -> subprocess.CompletedProcess[str]:
        if self._git_timed_out:
            return subprocess.CompletedProcess(["git", *args], 124, "", "git timed out earlier")
        try:
            result = _run_git(
                self.repository_root, *args, timeout=GIT_TIMEOUT_SECONDS, config=self._git_config, stdin=stdin
            )
            if result.returncode != 0 and self._is_line_ending_warning_only(result.stderr):
                return subprocess.CompletedProcess(
                    result.args,
                    0,
                    result.stdout,
                    result.stderr,
                )
            return result
        except FileNotFoundError:
            return subprocess.CompletedProcess(["git", *args], 127, "", "git is unavailable")
        except subprocess.TimeoutExpired:
            self._git_timed_out = True  # one hang is enough: later calls fail fast
            return subprocess.CompletedProcess(["git", *args], 124, "", "git timed out")

    @staticmethod
    def _is_line_ending_warning_only(stderr: str) -> bool:
        lines = [line.strip().lower() for line in stderr.splitlines() if line.strip()]
        if not lines:
            return False
        for line in lines:
            if not line.startswith("warning:"):
                return False
            if not any(marker in line for marker in LINE_ENDING_WARNING_MARKERS):
                return False
        return True

    def _tracked_blobs(self) -> dict[str, str]:
        # Without -z git quotes names with non-ASCII or special characters.
        result = self._git("ls-files", "-s", "-z")
        if result.returncode != 0:
            return {}
        tracked: dict[str, str] = {}
        for entry in result.stdout.split("\0"):
            details, separator, path = entry.partition("\t")
            if separator:
                tracked[path] = details.split()[1]  # mode, blob id, stage
        return tracked

    def _disable_filters(self) -> bool:
        """Blank every configured filter, which `status` runs on files it re-reads."""
        listed = self._git("config", "--list", "--name-only", "-z")
        if listed.returncode != 0:
            return False
        names = {
            name.rpartition(".")[0]
            for name in listed.stdout.split("\0")
            if name.startswith("filter.") and name.rpartition(".")[2] in _FILTER_OVERRIDES
        }
        self._git_config = tuple(
            (f"{name}.{key}", value)
            for name in sorted(names)
            for key, value in _FILTER_OVERRIDES.items()
        )
        return True

    def _with_filter(self, paths: list[str]) -> set[str]:
        """Which paths have a `filter` attribute; reading attributes starts no filter."""
        if not paths:
            return set()
        result = self._git("check-attr", "-z", "--stdin", "filter", stdin="\0".join(paths) + "\0")
        if result.returncode != 0:
            return set()
        fields = result.stdout.split("\0")
        return {
            path
            for path, value in zip(fields[::3], fields[2::3])
            if value not in ("unspecified", "unset", "set")
        }

    def _dirty_paths(self) -> set[str]:
        if not self._disable_filters():
            return set()
        # Looking inside a submodule would read that repository's config as well.
        result = self._git(
            "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"
        )
        if result.returncode != 0:
            return set()
        states: dict[str, str] = {}
        entries = iter(result.stdout.split("\0"))
        for entry in entries:
            if len(entry) >= 4:
                state = entry[:2]
                states[entry[3:]] = state
                if "R" in state or "C" in state:
                    next(entries, None)  # the name it was renamed or copied from
        # git stores what the filter makes of a file (git-lfs: a small pointer), so
        # without running it every such file looks modified once its timestamp moves.
        # Those count by what is staged or committed, which needs no filter.
        self._filtered = self._with_filter([path for path, state in states.items() if state != "??"])
        return {path for path, state in states.items() if state != " M" or path not in self._filtered}

    @staticmethod
    def _safe_target(value: str) -> tuple[str, str]:
        cleaned = value.strip().strip("`'\"").rstrip(".,;:")
        locator = ""
        if "#" in cleaned:
            cleaned, locator = cleaned.split("#", 1)
        elif "::" in cleaned:
            cleaned, locator = cleaned.split("::", 1)
        portable = cleaned.replace("\\", "/")
        if portable.startswith("./"):
            portable = portable[2:]
        path = PurePosixPath(portable)
        if not portable or path.is_absolute() or any(part in {".", ".."} for part in path.parts):
            return "", locator
        return portable, locator

    def _candidate_specs(self, item: str) -> list[tuple[str, str, str]]:
        raw = item.strip()
        explicit = EXPLICIT_PATTERN.match(raw)
        if explicit:
            kind = explicit.group(1).lower()
            target, locator = self._safe_target(explicit.group(2))
            return [(kind, target, locator)] if target else []
        if raw.lower().startswith(("http://", "https://", *COMMAND_PREFIXES)):
            return []

        tokens = BACKTICK_PATTERN.findall(raw)
        if not tokens:
            tokens = [raw]
        specs: list[tuple[str, str, str]] = []
        for token in tokens:
            target, locator = self._safe_target(token)
            if not target:
                continue
            direct = self.repository_root / Path(*PurePosixPath(target).parts)
            wiki_candidate = (
                self.wiki_root / Path(*PurePosixPath(target).parts)
                if self.wiki_root
                else None
            )
            if not direct.exists() and wiki_candidate and wiki_candidate.exists():
                target = wiki_candidate.relative_to(self.repository_root).as_posix()
                direct = wiki_candidate
            suffix = PurePosixPath(target).suffix.lower()
            if "/" not in target and not direct.exists() and suffix not in KNOWN_FILE_SUFFIXES:
                continue
            # A file that exists under its literal name is a path even when the
            # name has glob characters (route files such as `[...path].ts`).
            is_glob = not direct.exists() and any(char in target for char in "*?[")
            kind = "glob" if is_glob else "path"
            specs.append((kind, target, locator))
        return specs

    @staticmethod
    def _git_blob_id(data: bytes) -> str:
        """Git-compatible blob id of normalized content.

        Text is compared with LF line endings, so a CRLF working copy of an
        unchanged file has the same identity as its committed blob.
        """
        if b"\0" not in data:
            data = data.replace(b"\r\n", b"\n")
        header = f"blob {len(data)}\0".encode("ascii")
        return hashlib.sha1(header + data).hexdigest()

    def _file_identity(self, rel: str) -> str:
        identity = self._tracked.get(rel)
        full = self.repository_root / Path(*PurePosixPath(rel).parts)
        if full.is_file() and (
            identity is None or (rel in self._dirty and rel not in self._filtered)
        ):
            try:
                identity = self._git_blob_id(full.read_bytes())
            except OSError:
                identity = None
        return identity or "missing"

    def _identity_for_files(self, files: list[str], structural: bool = False) -> str:
        """Identity of the files backing one anchor.

        Directory and glob anchors are structural: only files appearing or
        disappearing change them. Content edits inside a broad anchor are too
        frequent to signal anything about the note that cites it.
        """
        if structural:
            entries = sorted(files)
        else:
            entries = [f"{rel}:{self._file_identity(rel)}" for rel in sorted(files)]
        return hashlib.sha256("\n".join(entries).encode("utf-8", "surrogatepass")).hexdigest() if entries else ""

    def _matching_files(self, kind: str, target: str) -> tuple[list[str], bool]:
        full = self.repository_root / Path(*PurePosixPath(target).parts)
        if kind == "glob":
            matches = sorted(
                rel
                for rel in set(self._tracked) | self._dirty
                if fnmatch.fnmatch(rel, target)
                and (self.repository_root / Path(*PurePosixPath(rel).parts)).is_file()
            )
            return matches, bool(matches)
        if full.is_dir() or kind == "dir":
            prefix = target.rstrip("/") + "/"
            matches = sorted(
                rel
                for rel in set(self._tracked) | self._dirty
                if rel.startswith(prefix)
                and (self.repository_root / Path(*PurePosixPath(rel).parts)).is_file()
            )
            return matches, full.is_dir()
        return [target], full.is_file()

    def _working_tree_state(self, target: str, files: list[str]) -> str:
        prefix = target.rstrip("/") + "/"
        if any(path == target or path.startswith(prefix) or path in files for path in self._dirty):
            return "modified_or_untracked"
        return "clean"

    def inspect(
        self,
        items: list[str],
        previous_snapshot: dict[str, dict[str, Any]] | None = None,
        verification_updated: bool = False,
    ) -> EvidenceReport:
        anchors: list[EvidenceAnchor] = []
        seen: set[tuple[str, str, str]] = set()
        for item in items:
            for kind, target, locator in self._candidate_specs(item):
                key = (kind, target, locator)
                if key in seen:
                    continue
                seen.add(key)
                files, exists = self._matching_files(kind, target)
                full = self.repository_root / Path(*PurePosixPath(target).parts)
                structural = kind in {"glob", "dir"} or full.is_dir()
                if locator and full.is_file():
                    try:
                        exists = exists and locator in full.read_text(encoding="utf-8", errors="ignore")
                    except OSError:
                        exists = False
                anchors.append(
                    EvidenceAnchor(
                        raw=item,
                        kind=kind,
                        target=target,
                        locator=locator,
                        exists=exists,
                        identity=self._identity_for_files(files, structural=structural),
                        working_tree_state=self._working_tree_state(target, files),
                        files=tuple(files),
                        structural=structural,
                    )
                )

        preliminary = EvidenceReport(
            declared_count=len(items),
            anchors=tuple(anchors),
            max_anchors=self.max_anchors,
        )
        # Without a previous snapshot there is no baseline to drift from: an
        # uncommitted edit to an anchored file is not evidence the note is wrong.
        changed: list[str] = []
        if previous_snapshot and not verification_updated:
            for key, value in preliminary.snapshot.items():
                if key in previous_snapshot and _anchor_changed(previous_snapshot[key], value):
                    changed.append(str(value["target"]))
            for key, value in previous_snapshot.items():
                if key not in preliminary.snapshot:
                    changed.append(str(value.get("target", key)))
        return EvidenceReport(
            declared_count=len(items),
            anchors=tuple(anchors),
            changed_targets=tuple(sorted(set(changed))),
            max_anchors=self.max_anchors,
        )

    def head_commit(self) -> str | None:
        # Memoised: an inspector lives for one indexing pass, so HEAD is fixed.
        if self._head is None:
            self._head = (read_head_commit(self.repository_root),)
        return self._head[0]

    def resolve_commit(self, commit: str) -> str | None:
        if commit not in self._resolved:
            self._resolved[commit] = self._resolve_uncached(commit)
        return self._resolved[commit]

    def _resolve_uncached(self, commit: str) -> str | None:
        commit = commit.strip()
        # Whatever a note holds arrives here; a control character or an oversized
        # argument would fail the process call instead of naming no commit.
        if (
            not commit
            or commit.startswith("-")
            or len(commit) > MAX_COMMIT_LENGTH
            or not commit.isprintable()
        ):
            return None
        result = self._git("rev-parse", "--verify", "--quiet", f"{commit}^{{commit}}")
        sha = result.stdout.strip()
        return sha if result.returncode == 0 and sha else None

    def changed_paths_since(self, commit: str) -> dict[str, str] | None:
        """`{path: status letter}` between `commit` and HEAD; one git diff per resolved commit."""
        head = self.head_commit()
        # A full commit id that was diffed before needs no lookup either.
        cached = self._diff_cache.get((commit, head or ""))
        if cached is not None:
            return cached
        resolved = self.resolve_commit(commit)
        if resolved is None or head is None:
            return None
        if resolved not in self._diffs:
            changed = self._diff_cache.get((resolved, head))
            if changed is None:
                changed = self._diff_name_status(resolved, head)
                if changed is not None:
                    for key in [key for key in list(self._diff_cache) if key[1] != head]:
                        self._diff_cache.pop(key, None)
                    self._diff_cache[(resolved, head)] = changed
            self._diffs[resolved] = changed
        return self._diffs[resolved]

    def _diff_name_status(self, resolved: str, head: str) -> dict[str, str] | None:
        result = self._git(
            "diff", "--no-ext-diff", "--no-textconv", "--name-status", "--no-renames", "-z", resolved, head
        )
        if result.returncode != 0:
            return None
        fields = result.stdout.split("\0")
        changed: dict[str, str] = {}
        for index in range(0, len(fields) - 1, 2):
            status, path = fields[index].strip(), fields[index + 1]
            if status and path:
                changed[path.replace("\\", "/")] = status[0]
        return changed

    def _wiki_prefix(self) -> str | None:
        if self.wiki_root is None:
            return None
        try:
            return self.wiki_root.relative_to(self.repository_root).as_posix().strip("/") + "/"
        except ValueError:
            return None

    def anchors_changed_since(self, report: EvidenceReport, commit: str) -> tuple[str, ...] | None:
        """Anchor targets changed between `commit` and HEAD (committed changes only).

        Structural anchors (dir/glob) count only added or deleted files.
        Anchors inside the wiki folder never count.
        """
        changes = self.changed_paths_since(commit)
        if changes is None:
            return None
        wiki_prefix = self._wiki_prefix()
        changed: set[str] = set()
        for anchor in report.anchors:
            if wiki_prefix and (anchor.target + "/").startswith(wiki_prefix):
                continue
            if anchor.structural:
                if anchor.kind == "glob":
                    matches = lambda path: fnmatch.fnmatch(path, anchor.target)
                else:
                    prefix = anchor.target.rstrip("/") + "/"
                    matches = lambda path: path.startswith(prefix)
                hit = any(status in {"A", "D"} and matches(path) for path, status in changes.items())
            else:
                hit = anchor.target in changes
            if hit:
                changed.add(anchor.target)
        return tuple(sorted(changed))
