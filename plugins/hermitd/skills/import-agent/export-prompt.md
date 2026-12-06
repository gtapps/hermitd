I am moving to a new agent (hermitd). Export your setup so it can be
imported. Change nothing.

Rules
- Copy original files. Never rewrite or summarize them. Keep each
  file's name and record its source path.
- For anything not in a file (schedules, connected apps, memory held
  by a service), save the raw output of your own listing command or
  tool, or write it out verbatim.
- No secrets: no API keys, tokens, passwords, cookies, auth files or
  .env files. Leave values out and name what you left out.
- Only what I or you authored. No bundled or marketplace skills, logs,
  caches or chat history.

Collect
1. persona/       who you are: name, role, tone
2. instructions/  standing instructions I gave you, and any standing
                  checklist you run on a timer
3. user/          what you know about me
4. memory/        long-term memory. If it is not in files, write
                  memory.md, one entry per line, oldest first:
                  [YYYY-MM-DD] - entry, my words verbatim
5. schedules/     every scheduled or recurring job, enabled or not:
                  name, when, time zone, full instruction, any wake
                  condition, where it reports
6. skills/        each skill I or you wrote, whole folder
7. mcp.json       MCP servers: command or URL, arguments, env var
                  names without values
8. channels.md    chat platforms you talk on
9. HANDOVER.md    your advice to the next agent: which instructions
                  are my intent and which are your own plumbing, what
                  each schedule is for, what should not carry over
10. MANIFEST.md   start with the lines "format: 1" and "complete: yes"
                  (or "complete: no"), then your product and version,
                  model, date, each file with its source path, and
                  what is missing

Deliver
- If you can only reply in chat: reply in one code block, each file
  starting with a line "=== path ===", and say whether it is complete.
- If you can write files: put it all in a folder named hermitd-import,
  zip it and give it to me.
- If you are Claude Code in this project: only schedules/, HANDOVER.md
  and MANIFEST.md are needed. The rest is already here.
