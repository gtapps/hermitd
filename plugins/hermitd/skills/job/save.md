# Save, start and change a job

The answers are on the task: its `## Proposal`, then the notes, where the latest wins. The job belongs to the task's chat and to the person who asked for it. What you may do now depends on whoever just said yes. If the end in answer 2, as last approved, has come, take none of the steps below. If this job's skill was saved, end it as in [SKILL.md](SKILL.md) § End and say so. If not, only say that the job never started and close this task's question: another job may have the same name.

After a restart, read the task and the skill, look up each part before you add it, and do only what is missing. On a turn nobody started, saving is refused: ask whoever may for one more yes, as in `create`, step 1, with the same `resume`, and finish in that turn. When the yes came from another chat, send results and questions to the task's chat with `channel-send .hermit --notice --task <id>` ([outbound.md](../channel-responder/outbound.md)), and tell the person who said yes only that it is done.

## `create`: after the answers are approved

1. **Check the right.** Skip this when the yes answered the admin question below. On a chat turn run `.hermit/bin/hermitd-run access .hermit show <this chat> job:manage <channel>:<user id>`, with the chat and sender of the message you are answering, and read `allowed`. If it is `false`, or a write is refused for `job:manage`, keep the task, or open one when none is open ([questions.md](../channel-responder/questions.md)), and ask whoever may: block it with `--waiting-on admin` and `{"purpose":"input","authority":"admin","rights":["job:manage"],"reaches":["<the job's chat>"],"generation":<next>,"closes_on":["no"],"resume":"/hermitd:job create"}`, without `closes_on` when the task holds other work, then send the answers as that task's question. Tell the person who decides, and stop.
2. **Write the skill** with the Write tool, yourself, as `.claude/skills/<name>/SKILL.md`. If that folder exists and is not this job, choose another name. It holds, in this order:
   - `metadata: {kind: job, chat: "<channel>:<chat id>"}` with the job's chat, not a thread of it, and a description that says what it does and when to use it
   - `Status: not started`, and the rule: unless the status is `running` and the end in answer 2 has not come, do nothing outside this chat, start nothing, and say so
   - the approved answers under one heading, with the same numbers, who approved them and when
   - **Parts:** the chat, this task, and later the id of each routine, watch and reminder
   - the steps. Its tasks have the dedupe key `job:<name>:<item>`. Long lists go in `references/`.
3. **Do the first one**, the item from answer 11.
   - It stays in this chat: show the result once and go to `start`, step 2.
   - It acts outside this chat: do not send. Write exactly what would go out, to whom and with which files, to `references/first.md` in the skill's folder, and show all of it. Block the task with that as a new question: `{"purpose":"input","authority":"<who>","generation":<next>,"resume":"/hermitd:job start"}`. `<who>` is `requester` when answer 4 names the person who asked for the job, `admin` when it names whoever runs the agent, and `chat` when it names someone else. For `admin`, block the task first and then send all of it as that task's question, as in step 1.

**Work you already do.** When someone asks to make existing work a job, it goes on unchanged while its answers wait. Then add the answers to the skill it already uses, with `Status: running`, keep its routine or watch, write their ids under **Parts**, and do no first one. Only when it has no skill, or a plugin's, write a small one that holds or calls the steps, and point the same routine or watch at it.

## `start`: after the first one is approved, or stayed in this chat

If the skill says `stopped` or `paused`, do nothing and say so. If the answer was no, send nothing and set up nothing: ask what to change, or whether to drop the job. If the notes say the first one went out, go to step 2. If answer 4 names someone else and the yes is not theirs, say whose yes it needs and ask again.

1. **Send that one**, exactly as `references/first.md` says. If anything changed since, show it again and wait for a new yes. Note on the task that you are about to, do it once, then check in the other system that it happened and note that too. If a note says you started and none says it happened, look there first. If you still cannot tell, ask, and do not repeat it.
2. **Check the right** of the person who just said yes, as in `create`, step 1, with `"resume":"/hermitd:job start"`: say that the first one went well and ask whether to start. After that yes, go on from here.
3. **Add what starts the job** through its owner: a routine, a watch whose description names this skill, or one line in the chat's instructions. Bind each to the task's chat, with the person who just said yes as `creator`. Set the review date with `/hermitd:later` as a reminder. Its `--chat` is always the task's chat, also when you look it up, move or cancel it from another one. Write each id under **Parts**. When one is refused, say who can do it and leave the status as it is.
4. **Write `Status: running`**, then save: `.hermit/bin/hermitd-run backup run --message 'Job: <name>' .claude/skills/<name>`. Close the task, unless it holds other work. Say when it runs next and how to change or stop it.

## `change`: after a change is approved

If the answer was no, change nothing. Check the right as in `create`, step 1, with `"resume":"/hermitd:job change"`. Then edit only the answers on the task and the parts they touch, through each part's owner, the review reminder included. Leave the status as it is and save with the `backup run` command from `start`, step 4. If the status is `not started`, check whether the first one was done, as in `start`, step 1. If not, go back to `create`, step 3, and show it again with the change. If it was, go on with `start`, step 2. Otherwise do not do a first one again, and close the task unless it holds other work. Say what is different now.
