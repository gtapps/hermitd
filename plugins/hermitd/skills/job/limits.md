# A job that acts without a yes each time

The answers are instructions you follow. They stop nothing by themselves. Until a real limit is in place, answer 4 says that every such action waits for a yes, or stays a draft. Turning the limit on is then a change to answers 4 and 6.

## Offer the call limit

For each connected tool the job would use alone, offer the [call limit](../../docs/build-your-agent.md#limit-how-often-a-tool-may-be-called) in answer 6. Name the exact tool as it appears in your tool list, the total from answer 6, and the end from answer 2, or the review date if the job has no end. Do not write a hook of your own.

Say what it does not do, in their words:

- It counts tries of one tool by name, including those someone approved and those of other jobs. When they run out, that tool stops for everyone until the owner renews it.
- It does not see who receives something, the amount, how many people one call reaches, another tool or a script.
- On an agent that runs directly on a computer, you could change it yourself. It stops mistakes. It is not a wall.

## Who turns it on

The lab does, on the host: it takes `security:permission-rules`, which nobody in chat has by default, a folder outside the agent's own, and a restart. Ask it one question with the tool, the total, the end and a link to the guide. Never test it with a real send.

Before the job acts alone, the next send a person approves must add a file to that folder. If it did not, the limit is not working: say so, and keep asking for a yes.

## When it is not enough

Use a check in the tool's own server, or a script from the lab, when the job uses a script, when the wrong person could receive something, when amounts differ, or when a missed hold would do real harm. For money, also set the cap in the service itself. Without those, keep asking for a yes.
