# Another transcription engine

The agent's own engine is one script, `.hermit/transcribe`. While it exists it transcribes every voice note, and nothing else does. The transcript is still saved in the channel log and posted in the chat.

The script gets the audio file's path as its only argument and prints the text. Printing nothing means nothing was heard. A non-zero exit means it failed. It has to be a complete program with a `#!` line, and it runs in the project folder with only `PATH`, `HOME`, `LANG` and the agent's own folders set, so it reads a key or an address from a file such as `.env`. It has about eight minutes.

## Use another engine

1. Write the script for the engine or service the person named. If audio will leave this computer for a service they did not name themselves, say so and ask first. Never put a key in the script.
2. Run `.hermit/bin/hermitd-run settings-edit .hermit/config.json get doctor.checks`. When a check there has the id `transcribe`, stop: the save would replace that check's script. Ask whether to rename the check first.
3. Save it with one Bash call of its own:

   ```bash
   .hermit/bin/hermitd-run script-save check transcribe --script-stdin <<'EOF'
   #!/bin/sh
   ...
   EOF
   ```

   If the save is refused, do what the refusal says. Never write the file another way: a change made outside this command waits for approval and voice notes stay without text.
4. If an audio file is at hand, run `.hermit/transcribe '<audio file>'` and check that it prints the words.
5. Tell them, in plain words, which engine is used from the next voice note on, and that the text is still saved and posted.

`.hermit/bin/hermitd-run script-save restore .hermit/transcribe` undoes the last change.

## Go back to the built-in engine

Delete `.hermit/transcribe`, for someone who may save it (`code:scripts`). The next voice note uses the built-in engine.
