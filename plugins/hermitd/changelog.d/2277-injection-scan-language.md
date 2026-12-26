### Changed

- Injection scans no longer match English phrases such as "ignore all previous instructions", so they behave the same in every language. Fake system tags, encoded shell commands and credential-shaped strings are still caught, and a heartbeat check removed earlier can still be put back.
- `import-scan` no longer marks a file with the `injection_marker` reason.
