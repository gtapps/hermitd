### Added

- `/hermitd:job` for something the agent looks after, such as "handle our supplier quotes". It shows twelve answers about how it will do it, marks its guesses and starts only after a yes. The first real action outside the chat, such as an email, is shown and gets its own yes. Changing, pausing, listing and ending a job work in chat too.
- The `job:manage` right, held by operators by default, to give the agent a job, change it or end it. A lab can give it to other groups, also for one chat. A member's request is asked in their chat when someone there holds the right. Anyone in a job's chat can pause it.
- Repeating work and reminders with no installed skill, such as "every Friday, tell us which deals are stuck". Any member can ask, and the agent sets it up at once instead of making a proposal. One that sends something outside the chat is shown first and waits for a yes.
- A [guide](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/build-your-agent.md#build-a-job-for-a-client) for labs that build a job for a client, with a prompt for a coding assistant, three levels of limits and a full example.
