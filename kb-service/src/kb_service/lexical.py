"""Lexical term extraction for hybrid search.

Dense embeddings miss exact identifiers, error codes, config keys, and acronyms
because those tokens carry little distributional signal. The terms produced here
feed the FTS5 keyword index in ``store.py``, which recovers them.
"""

from __future__ import annotations

import difflib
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

# Everyday software words that the embedding model's vocabulary lacks, so they
# would pass for product names. "Jenkins rollback" is not about a note on rollback.
SOFTWARE_WORDS = frozenset(
    {
        "admin", "alerting", "allowlist", "apis", "async", "asynchronous", "auditing",
        "autocomplete", "autoscaling", "backend", "backlog", "backups", "benchmark",
        "blacklist", "boilerplate", "breadcrumb", "bugfix", "caching", "callback",
        "callbacks", "changelog", "changeset", "checkbox", "checkout", "checksum", "cli",
        "codebase", "config", "containerization", "cron", "css", "csv", "datacenter",
        "dataset", "debugger", "debugging", "decryption", "denylist", "deserialization",
        "dns", "downtime", "dropdown", "endpoint", "enum", "env", "failover", "fallback",
        "faq", "firewall", "footer", "formatter", "formatting", "frontend", "handlers",
        "headers", "helpdesk", "hostname", "hotfix", "howto", "idempotent",
        "internationalization", "intranet", "invoice", "invoices", "json", "latency",
        "lifecycle", "linter", "linting", "localhost", "localization", "login", "logout",
        "lookup", "mappings", "microservice", "microservices", "middleware", "migrations",
        "mockup", "monorepo", "namespace", "navbar", "observability", "offboarding",
        "onboarding", "orchestration", "orchestrator", "pagination", "parser", "parsing",
        "payloads", "permissions", "placeholder", "plugin", "popup", "prod", "provisioning",
        "quarantine", "queues", "quickstart", "readme", "rebase", "refactor", "refactoring",
        "refund", "refunds", "regex", "reimbursement", "repo", "retries", "retry",
        "roadmap", "rollback", "router", "runbook", "sandbox", "scaffold", "scaffolding",
        "scalability", "scheduler", "schema", "schemas", "screenshot", "screenshots", "sdk",
        "serialization", "serverless", "sidebar", "signin", "signup", "snapshot",
        "snapshots", "spreadsheet", "stakeholder", "standup", "struct", "subnet",
        "subscriptions", "superuser", "synchronous", "teardown", "telemetry", "templates",
        "throttling", "throughput", "thumbnail", "thumbnails", "timeout", "timesheet",
        "timesheets", "tokenizer", "tokens", "tooltip", "troubleshooting", "unsubscribe",
        "upload", "uploads", "uptime", "uri", "url", "urls", "usability", "username", "ux",
        "virtualization", "voucher", "vpn", "walkthrough", "webhook", "whitelist", "wifi",
        "wireframe", "workflow", "workspace", "workstation", "wrapper", "wrappers", "yaml",
    }
)

_IDENTIFIER_MARKERS = ("_", ".", "-")

# Short words resemble too many others for a near match to mean anything.
_SIMILAR_WORD_MIN_LENGTH = 6
_SIMILAR_WORD_CUTOFF = 0.85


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


def is_written_as_name(text: str, term: str) -> bool:
    """True when ``text`` treats a term as a name: ``Loki``, ``SFTP``, ``Vault``.

    A name is never all lower case, and has a capital inside a sentence or
    several of them; the capital of a sentence's first word says nothing.
    """
    found = list(re.finditer(rf"(?<![A-Za-z0-9]){re.escape(term)}(?![A-Za-z0-9])", text, re.IGNORECASE))
    if any(match.group(0).islower() for match in found):
        return False
    return any(
        sum(char.isupper() for char in match.group(0)) > 1
        or re.search(r"[A-Za-z0-9,`(] ?\Z", text[: match.start()])
        for match in found
    )


def has_similar_word(text: str, terms: set[str]) -> bool:
    """True when a word of ``text`` differs from one of the terms by a typing slip."""
    terms = {term for term in terms if len(term) >= _SIMILAR_WORD_MIN_LENGTH}
    if not terms:
        return False
    words = [word for word in set(lexical_terms(text)) if len(word) >= _SIMILAR_WORD_MIN_LENGTH]
    return any(difflib.get_close_matches(term, words, 1, _SIMILAR_WORD_CUTOFF) for term in terms)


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
