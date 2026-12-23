---
id: log-shipping
kind: reference
scope: test-fixture
last_verified: 2026-07-18
status: active
applies_to: [integrations/log-shipping.md]
---
# Log shipping
## Use this when
Searching runtime logs or changing how long they are kept.
## Summary
Logs from every service are collected by fluentbit and stored in Loki for thirty days.
## Key facts
- Error reports are indexed in Elasticsearch for one year.
- Personal data is masked before a line leaves the host.
## Evidence
- generated: synthetic evaluation fixture
## Retrieval hints
log retention, runtime logs, error reports
