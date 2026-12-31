### Added

- `/hermitd:job` for work the agent keeps doing for someone. Ask in chat, such as "every Friday, a summary for my team": the agent shows twelve answers about how it will do it, marks its guesses and starts only after a yes. The first real action outside the chat, such as an email, is shown and gets its own yes. Changing, listing and ending a job work in chat too.
- A [guide](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/build-your-agent.md#build-a-job-for-a-client) for labs that build a job for a client, with a prompt for a coding assistant, three levels of limits and a full example.

### Changed

- New weekly work asked for in chat, with no installed skill for it, is agreed first and then set up, instead of becoming a proposal.
- A member's new job, and any change to it except its time, waits for someone who may let the agent write skills, operators by default. With nobody named to run the agent, that question waits on the computer it runs on, and only the agent's reply says so.
