### Added

- The agent's prompt says whose word counts when two instructions disagree: a request from someone who may change that instruction, `INSTRUCTIONS.md`, the chat's own instructions, remembered preferences, then the defaults.
- An instruction whose facts changed, such as a person it names who has left, holds that work and asks whoever can change it, instead of the agent choosing.
- Before a payment, a deletion or anything else hard to undo, the agent checks the source itself, not its memory or a message.
- A summary based on data older than its reader would expect gives the date of the data.
- A preference about how a piece of work is done is written where that work is defined, a skill or a routine included, and the reply says where it is.
- Cloud helpers, and routines that run on another model, get the shared rules too.
- A helper or worker that holds work because an instruction no longer fits sends that question to whoever runs the agent, instead of leaving it with the person who asked.

### Changed

- The agent's prompt, and the first reply to someone new, are shorter and in plain words. Each rule is stated once.
- Replies the agent writes use the language of the person who wrote. `language` is only for messages nobody asked for and for fixed texts such as the `!status` reply, and is no longer passed to Claude Code, which made every reply use it.
- Asked who can read a chat, the agent says the people in it and whoever runs the agent. What it repeats from one chat in another is a matter of discretion, stated once for every channel.
- An idea that goes against an instruction is dropped before it is reviewed, recorded or sent.
- Monthly ideas and proactive offers send nothing when there is nothing to suggest, and report a failed run once.
- A member who writes first is asked about their work, not about the agent's settings.
- The two printable guides are now `docs/company-contact-guide.md` and `docs/what-the-agent-can-do.md`.

### Fixed

- A task folder that could not be read looked like a month with no work. `task-report` now returns an error.
- A worker repeated an interrupted step without checking first whether it had taken effect.
- The connector and the chat instructions disagreed on whether one chat may be mentioned in another.
- A client who asked what the assistant costs heard only that it could not be shared. The reply now says who handles that.
- On a first message in another language, the agent could save the language and never send the answer.
- "How is the agent doing?" could run the full technical check instead of the short health summary.
- Told that a deploy or a delivery was under way, the agent could schedule a check nobody asked for. It now offers one.
- After its own browser failed, the agent could look for the operator's Chrome.
- When channel setup restarts the agent, it now says that the conversation resumes afterwards.
- Asked to confirm with several things waiting, the agent could leave a finished piece of work out of its question about which one was meant.
- The weekly health check could send a notice when its list of already sent alerts could not be saved, so the same alert could come again.

### Upgrade Instructions

1. Read `.hermit/resident-prompt.md` and `.hermit/helper-prompt.md`. When both are missing or empty, skip this step. Never edit either file. Write one `upgrade-attempt note` with `maintainer_only: true`, in plain words, with only what applies here:
   - `.hermit/resident-prompt.md` is non-empty: the agent runs on its own copy of the prompt, so the new text does not reach it. Two rules used to come from the chat skill or from Claude Code's language setting and now come only from the prompt, so give the first and third paragraphs of `<plugin_root>/prompts/resident.md` § Talking to people, to add to that file. Copy both exactly as they are in that file, in a code block after the line `Verbatim, do not translate:`, also when the rest of the note is in another language. Without the first, replies may not follow the language of the person who wrote. Without the third, nothing tells the agent to use discretion about what it repeats between chats. Say that the rest of the new prompt can be compared with their file too.
   - `.hermit/helper-prompt.md` is non-empty: the shared rules in `<plugin_root>/prompts/rules.md` changed, and helpers on this computer get them only when that file has them. Name the new ones: old data, hard to undo, and an instruction that no longer fits.
   - End with: changes to these files take effect at the next restart.
