"""Lexical term extraction for hybrid search.

Dense embeddings miss exact identifiers, error codes, config keys, and acronyms
because those tokens carry little distributional signal. The terms produced here
feed the FTS5 keyword index in ``store.py``, which recovers them.
"""

from __future__ import annotations

import re

_TOKEN_PATTERN = re.compile(r"[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*")
_CAMEL_BOUNDARY = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")

# Common English/tooling words carry little retrieval signal and would let a
# negative query spuriously match on shared filler. Kept intentionally small.
STOPWORDS = frozenset(
    {
        "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do",
        "does", "for", "from", "how", "i", "if", "in", "into", "is", "it", "its",
        "of", "on", "or", "our", "should", "so", "that", "the", "their", "then",
        "there", "these", "this", "to", "use", "used", "using", "was", "we",
        "what", "when", "where", "which", "who", "why", "will", "with", "you",
        "your",
    }
)

_IDENTIFIER_MARKERS = ("_", ".", "-")


def is_identifier_like(term: str) -> bool:
    """True for tokens that look like code identifiers, codes, or config keys.

    These are exactly the tokens dense retrieval tends to miss and lexical search
    must recover (``e11000``, ``wiki_search``, ``app.py``, ``404``). Plain English
    words are excluded so a single shared common word cannot admit a spurious
    lexical-only match for an otherwise-negative query.
    """
    if not term:
        return False
    if any(char.isdigit() for char in term):
        return True
    return any(marker in term for marker in _IDENTIFIER_MARKERS)


def lexical_terms(text: str) -> list[str]:
    """Tokenize text into lexical terms.

    Emits both the whole identifier (``wiki_search``) and its camel/snake
    subtokens (``wiki``, ``search``) so exact-identifier queries and their word
    parts both match. Stopwords and single characters are dropped, but numeric
    tokens (error codes such as ``404``) are preserved.
    """
    terms: list[str] = []
    for match in _TOKEN_PATTERN.finditer(text or ""):
        raw = match.group(0)
        pieces = {raw}
        for part in re.split(r"[._-]", raw):
            if part:
                pieces.add(part)
                for camel in _CAMEL_BOUNDARY.split(part):
                    if camel:
                        pieces.add(camel)
        for piece in pieces:
            token = piece.lower()
            if token in STOPWORDS:
                continue
            if len(token) < 2 and not token.isdigit():
                continue
            terms.append(token)
    return terms
