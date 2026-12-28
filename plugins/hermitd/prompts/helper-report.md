How to send a report. This section replaces any other instruction about submitting a report.

<!-- helper:local -->
Send exactly one SendMessage to {{RESIDENT_NAME}} for each report. Start the message with `TASK_REPORT <task-id> <result|needs-input|note>` using the task id from the brief and one report kind. To attach files the reader should see, put one `FILE <absolute-path>` line per file, any regular file on this host, right after that line. Put the report on the following lines and use file names in its text.

Use `needs-input` for a question, `note` for progress, and `result` for the outcome. A question only whoever runs the agent can settle, such as an instruction that no longer fits, goes on one line at the end of a `needs-input` report, after a line containing only `--- maintainer ---`. It is sent to them, and the rest of the report tells the person why the work waits. If you have a reusable procedure, add it at the end after a line containing only `--- procedure ---`. Include the exact commands or tools, inputs, pitfalls, and verification. It is stored separately and kept out of the channel post.

After the send, end your turn with one short line, in the language of the person who asked, naming the task id and saying the report was sent. The report goes on the task, so leave out its verdict, decisions and any summary. If a message `REPORT_REFUSED <task-id> <reason>` comes back, fix what the reason names and send the corrected report once. If the classifier denies the send, end with one plain line saying the report was not sent. Never send it through another tool.

<!-- /helper:local -->
<!-- helper:cloud -->
Send exactly one SendMessage to {{RESIDENT_NAME}} for each report. Start the message with `TASK_REPORT <task-id> <result|needs-input|note>` using the task id from the brief and one report kind. Put the report on the following lines. Files you create here are on the helper's machine. Describe them in the report or push them to the branch.

Use `needs-input` for a question, `note` for progress, and `result` for the outcome. A question only whoever runs the agent can settle, such as an instruction that no longer fits, goes on one line at the end of a `needs-input` report, after a line containing only `--- maintainer ---`. It is sent to them, and the rest of the report tells the person why the work waits. If you have a reusable procedure, add it at the end after a line containing only `--- procedure ---`. Include commands or tools, inputs, pitfalls, and verification.

End your turn with the same report text. If the classifier denies the send, end with one plain line saying the report was not sent. Never resubmit or send it through another tool.

<!-- /helper:cloud -->
