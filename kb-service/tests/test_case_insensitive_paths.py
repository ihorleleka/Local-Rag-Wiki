"""Note paths on a case-insensitive folder, simulated so that every platform runs it.

The service runs in a Linux container on Windows and macOS folders: a note opens
under any spelling there, while ``resolve()`` keeps the case that was typed.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_indexer_packets as packets  # noqa: E402


def _exists_in_any_case(path: Path, **_kwargs) -> bool:
    current = path.anchor
    for name in path.parts[1:]:
        try:
            names = os.listdir(current)
        except OSError:
            return False
        match = next((entry for entry in names if entry.casefold() == name.casefold()), None)
        if match is None:
            return False
        current = os.path.join(current, match)
    return True


class CaseInsensitivePathTests(packets.RealFrontmatterTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.wiki = self.wiki.resolve()
        self.write("rules/linked.md", "text")
        self.index = self.make_index()
        for name, replacement in (
            ("resolve", lambda path, strict=False: Path(os.path.abspath(path))),
            ("exists", _exists_in_any_case),
        ):
            patcher = patch.object(Path, name, replacement)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_a_note_is_known_by_its_name_on_disk(self) -> None:
        self.assertEqual(self.index.read_doc("Rules/LINKED.md")["path"], "rules/linked.md")

    def test_the_link_guard_holds_in_any_case(self) -> None:
        self.write("map.md", "[[rules/linked]]")
        for result in (
            self.index.delete_doc("rules/LINKED.md"),
            self.index.rename_doc("RULES/linked.md", "rules/other.md"),
        ):
            self.assertEqual((result["status"], result["reason"]), ("conflict", "inbound_links_exist"))
        self.assertEqual(os.listdir(self.wiki / "rules"), ["linked.md"])

    def test_writes_use_the_folder_and_file_that_exist(self) -> None:
        self.assertEqual(self.index.write_doc("RULES/new.md", "text")["path"], "rules/new.md")
        self.assertEqual(self.index.write_doc("Rules/Linked.md", "changed")["path"], "rules/linked.md")
        self.assertEqual(os.listdir(self.wiki), ["rules"])
        self.assertEqual(sorted(os.listdir(self.wiki / "rules")), ["linked.md", "new.md"])
        self.assertEqual((self.wiki / "rules" / "linked.md").read_text(encoding="utf-8"), "changed")
