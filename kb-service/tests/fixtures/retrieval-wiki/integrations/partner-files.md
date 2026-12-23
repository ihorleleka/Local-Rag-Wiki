---
id: partner-files
kind: reference
scope: test-fixture
last_verified: 2026-07-18
status: active
applies_to: [integrations/partner-files.md]
---
# Partner file exchange
## Use this when
Receiving price lists or stock files from a partner.
## Summary
Partners deliver files over SFTP; rclone copies them to object storage every hour.
## Key facts
- A file with a wrong checksum is moved to quarantine and the partner is told.
- Translations come back from Lokalise in the same way.
## Evidence
- generated: synthetic evaluation fixture
## Retrieval hints
price lists, stock files, partner delivery
