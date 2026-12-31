### Changed

- A question the agent has for whoever runs it goes only to a chat where someone may answer it. With no such chat it waits on the host, at session start and in `hermitd status`. This also covers forms, settings requests and proposals, and private chats with someone who may not answer.
- Briefs list only questions that can be answered in their chat. A brief for the chat the lab chose for questions now lists those asked there.
- Setup and `/hermitd:hermit-settings access` say when nobody may answer in the chat chosen for questions. `access show <chat> <right>` has `someone_may`.

### Fixed

- After an upgrade from before 1.5.0 with nobody named to run the agent, its questions no longer go to a lab chat where nobody can answer. The upgrade question about it asks who runs the agent from chat, and nobody is an answer.
- A reminder of a pending question reaches a chat on a channel where only the agent's reply tool can write.
- A request to let someone in goes only to a chat where someone holds that right.
- A question already asked twice in a chat where nobody may answer any more is listed on the host.

### Removed

- The line that told a chat its request was waiting for an answer from the people who run the agent.

### Upgrade Instructions

1. [script] Questions already asked twice in a chat where nobody may answer them can be asked again once someone is named there. Until then they wait on the host.
   run: task reask .hermit
   verify: task reask .hermit
