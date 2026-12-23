# Wiki Authoring Reference

Load this before creating, restructuring, or auditing notes. Small updates to an
existing note only need the rules in the skill.

## What Belongs in the Wiki

Keep knowledge that is expensive to rediscover from code: contracts between
components, approved decisions and their reasons, mandatory rules, operating
procedures, and confirmed findings from costly investigations. Leave out
implementation detail that code and tests already state, file inventories, task
status, and anything that changes on most commits.

One topic has one owning note. Update the owner instead of adding a second note,
and do not redefine policy, ownership, or product behavior without authority.

Where things go: `index.md` (map), `overview.md` (purpose and entrypoints),
`architecture.md` (major decisions), `rules/` or `coding-standards.md`,
`components/`, `features/`, `integrations/`, `operations/` runbooks, and
`investigations/`.

## Note Shape

Frontmatter (`applies_to` and `relations` are optional):

```yaml
---
id: stable-note-id
kind: reference
scope: project-specific
status: active
last_verified: YYYY-MM-DD
applies_to:
  - component-or-domain
relations:
  - depends_on: other-note.md
---
```

`relations` is a list of single-key maps `<type>: <target>`. Types:
`depends_on` (needs the target to hold), `implements` (realizes the target rule
or decision), `owns` (is the owning note for the target), `supersedes`
(replaces the target), `affects` (changes behavior of the target). A target is
a note path from the wiki root (`.md` optional) or an `applies_to` value of
another note; anything else is dangling. Targets are case-sensitive. Add only
relations a reader would act on.

Link notes in the text with `[[path/to/note]]`, also from the wiki root.

Required `##` sections by `kind`; a note missing them still indexes but is
reported as incomplete:

- `rule`: Use this when, Rule, Do, Do not, Evidence, Retrieval hints.
- `decision`: Use this when, Decision, Rationale, Consequences, Evidence, Retrieval hints.
- `reference`: Use this when, Summary, Key facts, Evidence, Retrieval hints.
- `runbook`: Use this when, Steps, Do not, Evidence, Retrieval hints.
- `glossary`: Terms, Aliases, Retrieval hints. Evidence is optional.
- `investigation`: Use this when, Context, Findings, Eliminated approaches,
  Scope and completeness, Evidence, Retrieval hints.

Write Do, Do not, Key facts, Steps, Findings, Evidence, Terms, Aliases and
Retrieval hints as lists.

A note with none of these sections has no search packet (`packet_not_compiled`).
A note whose frontmatter is not valid YAML is not indexed at all
(`invalid_frontmatter`): search does not find it until that is fixed.

Size: aim for 60-100 lines; split before 200 lines (`KB_NOTE_MAX_LINES`) or when
different questions need unrelated sections. A note that grows into a list of
every class or endpoint is an inventory: keep the contract and point at code.

## Evidence Anchors

Evidence lists the few repository locations that back the note's claims, one per
item. The service checks that they exist and reports when they change.

- Prefer specific files, public symbols (`path/to/File.cs#TypeName`; the text
  after `#` must occur in the file), and focused tests. Up to about five anchors
  is typical; more than 12 is flagged.
- Avoid whole directories, globs, and high-churn files such as composition roots
  or shared configuration. Directory and glob anchors are tracked only for files
  being added or removed, not content edits.
- A changed anchor is a hint to check the claim again, not a failure.

## Status and Freshness

- `pending`: unverified candidate, usually from `wiki_capture`; it needs no
  `last_verified`, and `wiki_verify` refuses it (`pending_note`). Overdue after
  7 days (`KB_PENDING_MAX_DAYS`). Check its claims in code, then either:
  - promote: `wiki_edit` the conclusion into the owning note, `wiki_verify` the
    owner, `wiki_delete` the pending note. If no note owns the topic, change
    `status: pending` to `active` and `wiki_verify` it instead;
  - or delete it.
- `active`: current, verified owner.
- `superseded`: kept as history; link the replacement and say what changed.
- `deprecated`: no longer applies; say why.

Age warnings (`KB_STALENESS_DAYS`, default 90) apply only to `rule` and
`decision` notes (`KB_STALENESS_KINDS`), because those are the notes whose
silent aging misleads.

## Verification Block

`wiki_verify` writes this block; the skill says when to use it:

```yaml
verification:
  commit: "3f9c2ab"
  date: YYYY-MM-DD
  by: agent
  result: confirmed
  scope: what was checked, one line
```

- `commit` is git HEAD at the time of the check. Outside a git checkout there is
  none, and the note stays queued as `baseline_unavailable`. Quote it if you
  write the block by hand.
- `by` is `agent` or `human`. `wiki_verify` always writes `agent`; `human` is
  for people who add the block by hand. Do not set it yourself.
- `result` is `confirmed` (also sets `last_verified`) or `uncertain` (leaves
  `last_verified` alone). `scope` is at most 200 characters.
- Each check replaces the block; the note's git history is the audit trail.

`wiki://verification` queues active notes, each with `reasons`:

- `evidence_changed`: an anchor changed between `commit` and HEAD.
- `dependency_changed`: a note it `depends_on` or `implements` (listed in `via`)
  has changed evidence.
- `uncertain`: the last check did not settle it.
- `never_verified`: no `last_verified` date.
- `stale`: a rule or decision past the age limit.
- `baseline_unavailable`: `commit` is missing or not in this checkout, for
  example after a squash merge.

A note without a block is never queued for a changed anchor. The queue is
updated when the service starts and within one watch interval (15 s by default)
of a commit; with `KB_WATCH_INTERVAL_SECONDS=0`, only at startup.

`wiki_verify` changes nothing and returns a `conflict` for `pending_note`,
`not_found`, `no_frontmatter` or `invalid_frontmatter` (fix the note first), and
`git_head_unreadable` (a repository without commits, or git data the service
cannot reach: tell the user).

## Writing Safely

- Managed mode: `wiki_read` the note, then `wiki_edit` with a unique fragment
  copied from it. Line-ending differences (CRLF vs LF) are tolerated; other
  whitespace must match. On `text_not_found` or `ambiguous_match` nothing was
  written: re-read and retry with more context instead of rewriting the note.
- Use `wiki_write` for new notes or deliberate rewrites, and `wiki_delete` or
  `wiki_rename` for path changes. Both refuse (`inbound_links_exist`) while
  another note names the path in a `[[link]]` or a relation: update the notes in
  `inbound_links` first. Ordinary Markdown links do not block; the answer lists
  the notes to fix in `markdown_links`.
- Search follows a write after a few seconds; `wiki_read` always returns the file
  on disk.
- One writer per note. Delegated agents return findings to the lead, which
  writes them.
- Local-file mode (or another worktree): edit files directly, keep the shape
  above, and validate as the skill describes.

## Audits

When asked to audit, sample real questions and check that the right owner comes
first, that pending notes are resolved, and that error-level schema findings are
fixed. Relation warnings (`malformed_relations`, `unknown_relation_type`,
`dangling_relation`, `self_relation`) mean a relation is ignored or points
nowhere; fix or drop it. Warnings and info findings are prompts for judgment, not a cleanup quota.
Report proposed fixes separately from applied ones.
