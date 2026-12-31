# Voice Notes

Before sending sensitive audio, check who can read the chat and whether [hosted fallback](#hosted-fallback) is configured. Turning off the chat echo leaves transcription, possible uploads and channel logging in place.

Voice-note transcription is enabled by default, for every audio attachment. The agent downloads the audio with the channel's tool, and a hook on that download transcribes it, saves the text and echoes `🎙️ "…"` in the same chat, whatever engine is used and whatever the agent remembers about voice notes. The agent then replies to the content as the sender's message. The transcript goes on the original inbound log row, up to 64 KB, preserving the sender and making the spoken words searchable when channel logging is enabled. Until then the row says `🎙️ (no transcript)`: it stays when nothing was heard, transcription failed or the agent never downloaded the audio. A note that already has its transcript is not transcribed or posted again. With channel logging off there is nothing to check, so downloading the same note twice can post it twice. Echoes do not ping everyone, here or roles; user mentions remain enabled.

Use `/hermitd:hermit-settings transcription` to turn transcription off. Disabled transcription downloads no engine or models and uploads no audio; the agent acknowledges the note without exposing a file path. Use `/hermitd:hermit-settings transcription-echo` to turn the echo off independently. To keep transcripts out of the channel log, turn [channel logging](config-reference.md) off for that channel (`channels.<name>.log_chats`). Each of the three takes `settings:change`. Both changes apply to the next voice note; Docker package changes take effect after the next `hermitd update`.

## Local transcription

The agent installs NeMo-Speech v0.4.0 with the Nemotron 3.5 ASR model and automatic language detection. Recordings longer than 30 seconds decode with cache-aware streaming (1.12-second chunks) so CPU time stays linear and avoids quadratic attention memory growth while returning one complete transcript. Tmux and Docker deployments prepare the engine and model in the background at boot. Hatch starts the same preparation for interactive installs. A voice note can also trigger preparation if needed.

The agent updates older automatic installations during preparation or on first use. If the update fails, the agent keeps using the working engine and retries at the next preparation. To keep a fixed version, put your own `nemo-speech` on PATH. The agent always prefers it and never updates or replaces it. You are responsible for its security updates.

Automatic installation supports Linux glibc x64 (x86-64-v3: `sse4_2`, `avx`, `avx2`, `fma`, `f16c`, `bmi2`), Linux glibc arm64 and Apple Silicon macOS. Intel Mac users and Linux x64 hosts without x86-64-v3 supply a locally built `nemo-speech` on PATH or configure hosted fallback. The automatic install lives under `.claude.local/nemo-speech/<platform>-<arch>/<version>/`, and the model uses about 742 MB of disk per agent under `.claude.local/nemo-speech/models/`. Peak transcription memory measured at two CPUs was about 1 GiB. Engine archives come from GitHub and the engine pulls the model from Hugging Face with `curl` from PATH. Both are checked against pinned SHA-256 hashes.

FFmpeg on PATH takes priority. Linux hosts download a pinned FFmpeg when it is missing. Docker images include FFmpeg by default through the `HERMIT_TRANSCRIPTION` build argument. Local transcription in Docker requires FFmpeg from the image or an existing installation. On macOS, install FFmpeg when it is missing:

```bash
brew install ffmpeg
```

`/hermitd:hermit-doctor` checks readiness without installing anything. A failed engine install records its error privately. To retry preparation, run `.hermit/bin/hermitd-run transcribe --prepare`.

A run has one 540-second deadline. A silent clip produces a request to resend or type the message; an unavailable engine produces a neutral acknowledgement that transcription failed, without setup instructions or paths in the chat. Spoken replies and streaming transcription are not included.

## Hosted fallback

When local transcription is unavailable, a present `GROQ_API_KEY` enables an audio upload to Groq with `whisper-large-v3-turbo`; `OPENAI_API_KEY` enables the OpenAI `gpt-transcribe` fallback. Groq takes priority. Keep keys in ignored environment files, never in config or chat. Without either key, the built-in transcriber sends no audio to a hosted transcription provider. The original recording still passed through the chat platform. Cloud requests have a maximum 60-second timeout within the shared deadline, and files over 25 MB are not uploaded. An available FFmpeg converts `.caf` attachments to WAV before upload. Other attachments are uploaded in their original format. Providers receive a language hint only when a language is configured. Silence detected locally does not trigger an upload.

While transcription is enabled, the netguard allowlist includes `huggingface.co`, `hf.co`, `api.groq.com` and `api.openai.com`. Existing Docker agents receive the allowlist at their next `hermitd restart` and the ffmpeg layer at their next `hermitd update`. See [security](security.md#script-argument-trust) for download and attachment trust boundaries.

## Other engines

To use another engine or service, ask the agent in chat ("use our own speech server for voice notes"), or save one script yourself as `.hermit/transcribe`. Its transcripts are saved and echoed like the built-in ones.

The script gets the audio file's path as its only argument and prints the text:

```bash
.hermit/bin/hermitd-run script-save check transcribe --script-stdin <<'EOF'
#!/bin/sh
. ./.env
curl -sf -H "Authorization: Bearer $SPEECH_KEY" -F "file=@$1" "$SPEECH_URL" | jq -r .text
EOF
```

- The result must name `.hermit/transcribe`. A doctor check of your own with the id `transcribe` takes that name first: rename it before you save.
- Printing nothing means nothing was heard. A non-zero exit means it failed.
- It runs in the project folder with only `PATH`, `HOME`, `LANG`, `HERMIT_DIR`, `CLAUDE_CONFIG_DIR` and `HERMIT_PLUGIN_ROOT` set, so read keys from a file. It is stopped after about eight minutes.
- While the file exists it is the only engine. When it fails, the agent says it could not transcribe the note. It never falls back to the built-in engine or to a hosted one.
- In Docker with the [network guard](docker-security.md) on, add the service's host to its allowlist.
- Saving it takes `code:scripts`. A change made any other way does not run until someone with that right accepts it: `script-save approve .hermit/transcribe`, or `script-save restore .hermit/transcribe` to undo it. `/hermitd:hermit-doctor` shows which engine is in use and whether it is waiting.
- To go back to the built-in engine, delete `.hermit/transcribe`.

On a GPU host, the script can call the `whisper` command of the Python `openai-whisper` package, installed in a virtual environment with ffmpeg.
