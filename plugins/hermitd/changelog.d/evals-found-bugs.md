### Changed

- `hermit-doctor` no longer claims "monthly report" and "what did I produce last month", which are usually about the operator's business. Ask for the evolution report to get the agent's own trends.
- `knowledge-lint` reports subfolders of `raw/` and `compiled/` that hold pages, since session start and retention skip them.

### Fixed

- `browser-store-copied` left a running browser recording on, so the video could show the secret. It now ends the recording first and keeps its file.
- `proposal.ts anchor` accepted a folder without `config.json` and created state in it. It now returns `config_missing`.
- A heartbeat checklist line about something waiting too long could come back under a generic key, so its repeats were not matched to that line.
- The chat instructions disagreed on "later" as a reply to a pending decision. It now always leaves the decision waiting, unless the decision offers it as an option.
