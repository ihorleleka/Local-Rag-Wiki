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

## Note Shape

Frontmatter (all fields required except `applies_to` and `relations`):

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

`relations` is an optional list of single-key maps `<type>: <target>`. Types:
`depends_on` (needs the target to hold), `implements` (realizes the target rule
or decision), `owns` (is the owning note for the target), `supersedes`
(replaces the target), `affects` (changes behavior of the target). A target is
a note path (`.md` optional) or an `applies_to` value of another note;
anything else is dangling. Targets are trimmed and case-sensitive, and
duplicates collapse to one edge. Add only relations a reader would act on.

Required `##` sections by `kind`; a note missing them still indexes but is
reported as incomplete:

- `rule`: Use this when, Rule, Do, Do not, Evidence, Retrieval hints.
- `decision`: Use this when, Decision, Rationale, Consequences, Evidence, Retrieval hints.
- `reference`: Use this when, Summary, Key facts, Evidence, Retrieval hints.
- `runbook`: Use this when, Steps, Do not, Evidence, Retrieval hints.
- `glossary`: Terms, Aliases, Retrieval hints.
- `investigation`: Use this when, Context, Findings, Eliminated approaches,
  Scope and completeness, Evidence, Retrieval hints.

A note without frontmatter or recognizable sections does not compile into a
search packet; `wiki_schema_report` lists it as `packet_not_compiled`.

Size: aim for 60-100 lines; split before 200 lines (`KB_NOTE_MAX_LINES`) or when
different questions need unrelated sections. A note that grows into a list of
every class or endpoint is an inventory: keep the contract and point at code.

## Evidence Anchors

Evidence lists the few repository locations that back the note's claims. The
service checks that they exist and reports when they change.

- Prefer specific files, public symbols (`path/to/File.cs#TypeName`), and
  focused tests. Up to about five anchors is typical; more than 12 is flagged.
- Avoid anchoring to whole directories, globs, and high-churn files such as
  composition roots or shared configuration. Directory and glob anchors are
  tracked only for files being added or removed, not content edits.
- A changed anchor is a hint to re-check the claim during an audit, not a
  failure. When you re-check and the note still holds, record it with
  `wiki_verify`.

## Status and Freshness

- `pending`: unverified candidate, usually from `wiki_capture`. Resolve within
  about a week (`KB_PENDING_MAX_DAYS`, default 7): verify and promote the
  conclusion into its owner, or delete it. Overdue pending notes are reported.
- `active`: current, verified owner.
- `superseded`: kept as history; link the replacement and say what changed.
- `deprecated`: no longer applies; say why.

Age warnings (`KB_STALENESS_DAYS`, default 90) apply only to `rule` and
`decision` notes (`KB_STALENESS_KINDS`), because those are the notes whose
silent aging misleads. Record checks with `wiki_verify` only after checking the claim.

## Verification Block

`wiki_verify` writes an optional `verification:` block in frontmatter:

```yaml
verification:
  commit: 3f9c2ab
  date: YYYY-MM-DD
  by: agent
  result: confirmed
  scope: what was checked, one line
```

- `commit` is the git HEAD when the check was recorded; `date` is the day;
  `scope` is at most 200 characters. Outside a git checkout `wiki_verify`
  records no commit, so the note stays queued as `baseline_unavailable`.
- `by` is `agent` or `human`. `wiki_verify` always writes `agent`; `human` is
  for people who add or keep the block by hand. Do not set it yourself.
- `result` is `confirmed` (also sets `last_verified`) or `uncertain` (leaves
  `last_verified` alone and says in `scope` what is unclear).
- Git history of the note is the audit trail; each check replaces the block.
- `wiki://verification` queues active notes with reasons: `evidence_changed`
  (an anchor changed between `commit` and HEAD), `dependency_changed` (a note
  it `depends_on` or `implements` has changed evidence), `uncertain`,
  `never_verified`, `stale`, `baseline_unavailable` (`commit` missing or not in
  this checkout). Pending, deprecated and superseded notes are not queued.
  The queue follows a new commit within one watch interval (15 s by default)
  while the service runs, and at startup; with the watcher disabled
  (`KB_WATCH_INTERVAL_SECONDS=0`), only at startup.
- Notes without a block keep the old behaviour: a changed anchor is only an
  audit hint, and the note is never queued for it.

## Writing Safely

- Managed mode: `wiki_read` the note, then `wiki_edit` with a unique fragment
  copied from it. Line-ending differences (CRLF vs LF) are tolerated; other
  whitespace must match. On `text_not_found` or `ambiguous_match` nothing was
  written: re-read and retry with more context instead of rewriting the note.
- Use `wiki_write` for new notes or deliberate rewrites, and `wiki_delete` or
  `wiki_rename` for path changes; both refuse while other notes link to the path.
- Search results reindex in the background after a write; `wiki_read` always
  returns the file on disk.
- One writer per note. Delegated agents return findings to the lead, which
  writes them.
- Local-file mode (or another worktree): edit files directly, keep the shape
  above. Validate with `wiki_schema_report` when the wiki tools are available;
  only otherwise (or in another worktree) run `npx -y @ihorleleka/wiki-kit schema-report <repository root>`,
  once, as it starts a temporary container.

## Audits

When asked to audit, sample real questions and check that the right owner comes
first, that pending notes are resolved, and that error-level schema findings are
fixed. Relation warnings (`malformed_relations`, `unknown_relation_type`,
`dangling_relation`, `self_relation`) mean a relation is ignored or points
nowhere; fix or drop it. Warnings and info findings are prompts for judgment, not a cleanup quota.
Report proposed fixes separately from applied ones.
