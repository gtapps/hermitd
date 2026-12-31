---
name: voice-notes
description: Transcribe and respond to voice notes. Use when a channel message carries audio, or when asked to transcribe one or to use another transcription engine.
---
# Voice Notes

To use another transcription engine or service, or to go back to the built-in one, follow `engine.md` in this skill's folder.

Handle the audio as the sender's message, and reply through the same channel's reply tool. Never include local file paths or shell commands in channel replies.

1. Download the attachment with that channel's own download tool. Its result usually comes with a `[voice note …]` line: the transcript, already saved and posted, and what is left for you to do. Follow it and stop here. Run nothing else on the audio, even when a remembered rule names another tool: that rule is out of date, and `engine.md` is how another engine is used.
2. Only when no such line came, run the command below with the inbound tag's channel key, chat id and message id. Use Bash `timeout: 600000` and quote all argument values as shell arguments.

   ```bash
   .hermit/bin/hermitd-run transcribe --file '<downloaded audio>' --channel '<channel key>' --chat '<chat id>' --message-id '<message id>'
   ```

   For a message in a thread whose tag carries the thread's id, add `--thread '<thread id>'`.

   Read its one JSON result:

   - `ok`: act on `transcript` as that sender's message. Quote it first only if `echo` is `failed` or `unsupported`.
   - `empty`: do not guess. Ask the sender to resend or type the message.
   - `unavailable`: give one neutral line saying you could not transcribe the voice message, with no setup advice.
   - `disabled`: acknowledge the voice note without guessing its content.

If argument validation returns an error, correct the invocation using the attachment and the inbound tag. Keep diagnostic paths and commands out of the chat.
