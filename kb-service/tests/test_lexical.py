from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from kb_service.lexical import is_identifier_like, lexical_terms


class LexicalTermTests(unittest.TestCase):
    def test_identifiers_yield_whole_and_subtokens(self) -> None:
        terms = set(lexical_terms("call wiki_search and OrderId handling"))
        self.assertIn("wiki_search", terms)
        self.assertIn("wiki", terms)
        self.assertIn("search", terms)
        self.assertIn("orderid", terms)
        self.assertIn("order", terms)
        self.assertIn("id", terms)

    def test_stopwords_dropped_but_numeric_codes_kept(self) -> None:
        terms = lexical_terms("how to handle error 404 and E11000")
        self.assertNotIn("how", terms)
        self.assertNotIn("to", terms)
        self.assertIn("404", terms)
        self.assertIn("e11000", terms)
        self.assertIn("handle", terms)


class IdentifierHeuristicTests(unittest.TestCase):
    def test_codes_and_identifiers_are_identifier_like(self) -> None:
        for term in ("e11000", "404", "wiki_search", "app.py", "kb-top-k"):
            self.assertTrue(is_identifier_like(term), term)

    def test_plain_words_are_not_identifier_like(self) -> None:
        for term in ("production", "policy", "encryption", "authentication"):
            self.assertFalse(is_identifier_like(term), term)


if __name__ == "__main__":
    unittest.main()
