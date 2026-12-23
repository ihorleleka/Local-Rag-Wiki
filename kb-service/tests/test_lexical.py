from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from kb_service.lexical import has_similar_word, is_identifier_like, is_written_as_name, lexical_terms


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


class NameTests(unittest.TestCase):
    def test_a_name_is_capitalised_inside_a_sentence_and_never_lower_case(self) -> None:
        for text, term in (
            ("Logs are shipped to Loki every minute.", "loki"),
            ("SFTP uploads run at night.", "sftp"),
            ("Secrets live in `Vault`.", "vault"),
            ("Built with GraphQL.", "graphql"),
        ):
            self.assertTrue(is_written_as_name(text, term), text)
        for text, term in (
            ("Connection limits apply.", "connection"),
            ("## Limits\nConnection count\n\nTimeout is 5.", "connection"),
            ("## Limits\nConnection count\n\nTimeout is 5.", "timeout"),
            ("Open the Setup page before any setup.", "setup"),
            ("The reaper removes files.", "reaper"),
            ("See Lokalise.", "loki"),
        ):
            self.assertFalse(is_written_as_name(text, term), text)


class SimilarWordTests(unittest.TestCase):
    def test_slips_count_and_other_words_do_not(self) -> None:
        text = "A database migration takes a lock. The connection drops."
        for typo in ("databse", "migratoin"):
            self.assertTrue(has_similar_word(text, {typo}), typo)
        for other in ("salesforce", "kafka", "loc", "datasheet", "collection"):
            self.assertFalse(has_similar_word(text, {other}), other)
        self.assertFalse(has_similar_word(text, set()))


class IdentifierHeuristicTests(unittest.TestCase):
    def test_codes_and_identifiers_are_identifier_like(self) -> None:
        for term in ("e11000", "404", "wiki_search", "app.py", "kb-top-k"):
            self.assertTrue(is_identifier_like(term), term)

    def test_plain_words_are_not_identifier_like(self) -> None:
        for term in ("production", "policy", "encryption", "authentication"):
            self.assertFalse(is_identifier_like(term), term)


if __name__ == "__main__":
    unittest.main()
