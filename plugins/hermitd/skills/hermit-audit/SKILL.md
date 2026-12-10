---
name: hermit-audit
description: Audit how the agent has been doing and list the changes worth approving, typed by the maintainer in a terminal or the Claude app. Read-only; it changes nothing.
disable-model-invocation: true
argument-hint: "[--days N] [--model <alias>] [--effort <level>]"
---

With `--inline` in the arguments, read `audit.md` in this skill's folder and do the audit in this session, following it exactly.

Otherwise start the `hermitd:hermit-auditor` agent once, in the foreground. Give it the absolute path of `audit.md` in this skill's folder, the arguments as typed, and the project root. When the arguments carry `--model <alias>` or `--effort <level>`, pass them as the Agent call's model and effort. Relay the agent's report unchanged and add nothing.
