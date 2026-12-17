"""Bounded change log for note changes."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from kb_service.change_log import ChangeLog, diff_note_hashes  # noqa: E402


class ChangeLogTests(unittest.TestCase):
    def test_record_assigns_increasing_seq_and_uri(self):
        log = ChangeLog()
        log.record([("created", "a b.md")])
        result = log.since(0, log.epoch)
        self.assertEqual(
            result["events"],
            [{"seq": 1, "kind": "created", "path": "a b.md", "uri": "wiki://notes/a%20b.md"}],
        )
        self.assertFalse(result["reset"])
        self.assertEqual(result["seq"], 1)

    def test_record_refresh_names_the_resource_not_a_note(self):
        log = ChangeLog()
        log.record([("created", "a.md")])
        log.record_refresh("wiki://verification")
        self.assertEqual(
            log.since(1, log.epoch)["events"],
            [{"seq": 2, "kind": "refreshed", "path": "", "uri": "wiki://verification"}],
        )

    def test_since_returns_only_newer_events(self):
        log = ChangeLog()
        for name in ("a.md", "b.md", "c.md"):
            log.record([("created", name)])
        events = log.since(2, log.epoch)["events"]
        self.assertEqual([e["seq"] for e in events], [3])

    def test_unknown_epoch_resets(self):
        log = ChangeLog()
        log.record([("created", "a.md")])
        result = log.since(0, "other")
        self.assertTrue(result["reset"])
        self.assertEqual(result["events"], [])
        self.assertEqual(result["epoch"], log.epoch)
        self.assertEqual(result["seq"], log.seq)

    def test_missing_epoch_resets(self):
        log = ChangeLog()
        self.assertTrue(log.since(0, None)["reset"])

    def test_too_old_since_resets(self):
        log = ChangeLog(max_entries=2)
        for name in ("a.md", "b.md", "c.md"):
            log.record([("created", name)])
        self.assertTrue(log.since(0, log.epoch)["reset"])
        result = log.since(1, log.epoch)
        self.assertFalse(result["reset"])
        self.assertEqual([e["seq"] for e in result["events"]], [2, 3])

    def test_since_current_seq_is_empty_not_reset(self):
        log = ChangeLog()
        log.record([("created", "a.md")])
        result = log.since(1, log.epoch)
        self.assertEqual(result["events"], [])
        self.assertFalse(result["reset"])

    def test_diff_note_hashes(self):
        before = {"a": "1", "b": "1", "c": "1"}
        after = {"a": "1", "b": "2", "d": "1"}
        self.assertEqual(
            diff_note_hashes(before, after),
            [("updated", "b"), ("deleted", "c"), ("created", "d")],
        )


if __name__ == "__main__":
    unittest.main()
