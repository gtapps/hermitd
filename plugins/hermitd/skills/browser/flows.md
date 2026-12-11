# Saved flows

A saved flow replays the request a page used to fetch its data, so a repeated read returns the answer in one call without loading the page. agent-browser captures requests from launch on this agent; never pass `--capture`. Run each `flow` command through the same browser wrapper and `--task` you open pages with, after the browser claim a page would need; if you have no wrapper command yet, invoke `/hermitd:browser` first. A routine that reports when a page changed, on a page with no data request to save, follows [page-changes.md](page-changes.md).

Name a flow after the routine id, adding what it reads when the routine reads more than one page, or for a repeated lookup, a name specific to what it reads. Saving under an existing name on the same site replaces that flow.

1. Run the flow first, before opening any page: `flow run <name>`, with `--param` for any value that changes per run. Pass `--fields` and `--limit` for only what the routine reports. For a repeated lookup with no known name, find it with `flow list --origin <host>`.
2. Act on the result:
   - Data, verified: use it. That read is done.
   - `auth_expired`: invoke `/hermitd:browser` for sign-in (saved login, then Take over), then run the flow again.
   - `no saved flow named`: this is the first run. Do the routine on the page as usual, then save it (step 3).
   - `drifted`, or data with `verified: false`: the site changed. Do the routine on the page, then save it again.
   - `this session is not capturing flows`: flows are off on this agent. Do the routine on the page, do not save, and do not pass `--capture`.
   - Any other failure: do the routine on the page.
3. To save, run `flow steps` once the routine has read its data, then `flow save <name> --from <first step after any sign-in> --to <step that fetched the data> --description "<what it reads>"`. Pass `--param name=value` for every value that changes per run, such as a date, a page number or a search term. Then read the answer through `flow run <name>`, which checks it.

Do not keep a flow whose output request is a sign-in, or one fixed to items that happened to be on screen. Do not save flows on social networks or sites with bot protection.

A flow run that lists writes asks for confirmation before sending them. Confirm one request, with `--allow-write <id>` or `confirm <id>`, only when it is the flow's output, it is the data request the routine reads (not a sign-in), and the routine already sends it on the page. Never use `--allow-write all` and never confirm any other write. Sending, posting, uploading, paying and confirming stay on the page.
