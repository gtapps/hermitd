# Saved watches

Return to [SKILL.md](SKILL.md) for status, stopping, and event handling. Save a watch when the watch itself is the request, even inside a task thread. A watch that is a step toward another outcome is temporary.

## Create

1. Choose a filename-safe lowercase id that never starts with `adhoc-`. Read `config.json` and avoid existing ids. Write a check that prints the current state and exits 0 when observed; exit nonzero when observation fails. The helper supplies `WATCH_LAST_STATE` with the last successful state for hysteresis. An operator's own script may be the check. When the state is on a web page only the browser can read, build the check from [page-changes.md](../browser/page-changes.md). For a stream source, keep a plain stream command instead.
2. Build an entry `{id, description, command, class, enabled, chat?, creator?}` with `class` `"poll"` or `"stream"`. Write `description` as the request plus, when the request makes it clear, the step each event should prepare, such as "Tell me when a new support ticket comes in; draft a reply for the ones that need one". Keep it short: every event prints it. For a poll, use `.hermit/bin/hermitd-run watch-poll <id> --every <interval> -- "<check>"` with a default interval of `5m` and a minimum of `1m`. The command runs under `bash -c`, so pass the check as one double-quoted argument and escape `"`, `\`, `$` and backticks inside it; otherwise the outer shell takes its pipes, redirects and `$WATCH_LAST_STATE`. Commands run from the project root and inherit its environment; shell profile functions are unavailable. Use project-relative paths or `.hermit/bin/hermitd-run`, because the plugin path in skill text is versioned.
3. Use `enabled: true`. On a chat turn bind `chat` to the asking chat's `<sourceKey>:<chat_id>` and set `creator` to the sender's `<sourceKey>:<user_id>`. From the terminal omit both. Never silently target another chat.
4. In a call of its own, append the JSON object on stdin, through a heredoc with a quoted delimiter so the shell passes it unchanged:

   ```bash
   .hermit/bin/hermitd-run settings-edit .hermit/config.json append monitors --value-stdin <<'ENTRY'
   <entry>
   ENTRY
   ```

   On `duplicate_id`, read the matching entry: if its command is identical, say it is already being watched and do not write. Otherwise choose a new id and retry once. On an error, report it. A refusal is final, with no substitute path. When the saved description names a prepared step, say it once in the confirmation, with how to keep plain alerts instead.
5. A separate review reads the command, and the script it starts, before the watch runs, so the call can take a few seconds. `OK` means it is on. For `watch_held`, tell the asker in one line, in their language, by `reason`:
   - `refused`: the review found it unsafe, so it is off. Do not reword the check and save it again to get it through. Someone with the `watch:manage-any` right can accept it as it is: `.hermit/bin/hermitd-run script-save approve watch:<id>`, then § Enable.
   - `unreviewed`: the review could not run. The watch starts by itself once a later one passes it.
   - `review_off`: the lab turned reviews off, so it waits for that same approval.

## Enable

When someone asks to turn a saved watch on, or for `/hermitd:watch enable <id> --answer <answer>` with a yes that `task answer` accepted in the watch's owning chat, read the current `monitors[]`, find the id and its current index, then run:

```bash
.hermit/bin/hermitd-run settings-edit .hermit/config.json set monitors.<n>.enabled true
```

A no is final: leave the watch disabled. If the watch is absent, belongs to another chat, or is already enabled, report its status instead of writing. A refusal is final, with no substitute. Read the result as in § Create step 5.

## Met

A saved watch's `description` records the request it serves. When an event meets that request's end condition (the deploy finished, the price dropped), judge it from the request's intent, report it, then ask the watch's chat whether to stop watching. Write the question in the chat's language. Run `task-open` (Commands) with:

```bash
--title '<question>' --done 'Answer recorded' --requester agent --conversation '<the watch's chat>' --waiting-on chat --dedupe-key 'watch-stop:<id>' --decision '{"purpose":"input","authority":"chat","generation":1,"resume":"/hermitd:watch stop <id> --answer {answer}"}' --asked
```

Leave out `--asked` when the question was not sent. Use the entry's `chat`, or the home chat when it has none. A yes stops the watch; a no leaves it running. If queuing fails, report it and leave the watch running.

Validate the question target and use [the durable-question contract](../channel-responder/questions.md). Resume only from a matching `task answer` result; a no answer is input, never task cancellation.
