### Added

- Your own transcription engine for voice notes: ask the agent in chat, or save a script as `.hermit/transcribe` with `script-save check transcribe`. Its transcripts are saved and posted like the built-in ones.
- `🎙️ (no transcript)` in the channel log for a voice note whose text is missing.

### Changed

- Turning the channel log on or off (`knowledge.channel_log_enabled`, `channels.<name>.log_chats`) takes `settings:change`, by default operators.
- Transcripts up to 64 KB are kept in the channel log, instead of 8 KB.

### Fixed

- Voice notes whose transcript was never saved or posted because the agent used another transcription tool or skipped a step. Every downloaded voice note is now transcribed, saved and posted once. If you had told the agent to transcribe voice notes with your own tool, that rule stays but no longer decides: ask the agent to set your tool up as its transcription engine.
- Long transcripts cut off in the chat when posting took more than 10 seconds.
