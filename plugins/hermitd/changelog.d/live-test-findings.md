### Fixed

- When messages from several people reach the agent together while it is still replying, it now changes nothing protected and asks for the request again on its own. Before, it could go by the wrong person's rights. This affects every agent that more than one person can write to. The same now holds when a chat message arrives beside text typed at the terminal, when a turn goes on after a Stop hook, and when background work for several people finishes together.
- A lead, or anyone else the lab lets decide on a job, can say yes in the chat where the job was asked for, also when the lab sends the agent's questions to another chat. Before, that yes was refused. Questions the lab keeps on the host are still answered there.
- An agent on a host whose Claude process was killed stayed down with one notice, because its leftover monitors still looked alive. The watchdog now restarts it at its next check, and the leftover monitors end by themselves without taking a due routine.
- "Your agent was not restarted" was also sent when another waiting restart had already restarted the agent.
- An upgrade no longer asks before it removes the old default `MAX_THINKING_TOKENS` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` values. Values changed by hand stay.
- A yes to an upgrade question could end with nothing applied and nobody told. The agent now says when the change is no longer needed, or when it was refused, with the command to run on the host.
