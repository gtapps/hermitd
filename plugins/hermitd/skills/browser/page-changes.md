# Page changes

To tell someone when a page changes, and only the browser can read that page, keep a baseline snapshot and compare the page against it. A page a plain command can read needs no browser: its check is that command. Browser commands and sessions follow the browser skill: invoke `/hermitd:browser` first when it is not loaded.

The baseline is `.hermit/state/page-baselines/<id>.txt`, where `<id>` is the watch id or the routine id. It holds one `snapshot` of the part the person cares about: scope it with `-s <selector>` and `-c`, and use the same snapshot options every time that baseline is written or compared.

## Save the baseline

1. In an anonymous session, open the page and write the snapshot to the baseline file.
2. Read the file. If it shows a sign-in, a consent wall or a bot check instead of the content asked about, do not watch the page this way: say why. If the content is missing because the page was still loading, add the wait the upstream guide gives, here and in the check.
3. Open the page again and run `diff snapshot --baseline <file>` with the same options. Anything other than `No changes detected` means the page differs on every load: narrow the selector to the part that matters, or tell the person this page cannot be watched for changes.

## Watch it

Save the watch through `/hermitd:watch`. Its check prints a checksum of the snapshot, so the watch stays silent until the page differs:

```bash
shut() { .hermit/bin/hermitd-run browser-agent --session watch-<id> close >/dev/null; }; trap shut EXIT; .hermit/bin/hermitd-run browser-agent --session watch-<id> open <url> >/dev/null && .hermit/bin/hermitd-run browser-agent --session watch-<id> snapshot <options> | cksum
```

Keep `open` chained to `snapshot` with `&&`: after a failed load the snapshot is the browser's error page, which would read as a change. Write the check with no single quotes, and a selector in double quotes: the entry is appended as one single-quoted argument. A check is stopped after 30 seconds; when the page needs longer, add `--timeout <seconds>` (300 at most) after `--every <interval>`. End the watch's `description` with `(on an event, follow page-changes.md in the browser skill)`: the description is all an event shows.

Only the saved check uses `.hermit/bin/hermitd-run browser-agent`; your own commands use the wrapper as the browser skill gives it.

On an event from that watch other than `failing`, open the page in a session of your own, named apart from the check's, and run `diff snapshot --baseline <file>`. `No changes detected` means there is nothing to report. Otherwise report what changed in plain words, then write a fresh snapshot over the baseline. Close the session either way.

## In a routine

A watch has no sign-in and no task to claim the signed-in profile, so a page behind the agent's sign-in is checked by a routine instead. The first run saves the baseline. Each later run opens the page under the routine's task, runs the same diff against the baseline, reports a change and replaces the baseline.
