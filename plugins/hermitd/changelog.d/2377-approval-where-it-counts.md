### Added

- Channel setup can save "everything on the host" for approval questions, technical details and spending.

### Changed

- With no place chosen for approval questions (`send.operator_question`), one that comes from a request in chat is asked in that chat when someone there may answer it. It waited on the host before, also when an operator had just said yes in chat.
- Someone who may approve hears when a yes in their chat does not count, because the lab chose another place.
- Choosing a place for these questions comes with a plain line that a yes counts only there or on the host.

### Fixed

- A question that broke off halfway through sending could be answered with a yes.
- A question written for the lab's chat could be repeated in the chat the work came from after the lab removed that route.
- A chat that only the reply tool reaches was never told that an answer was awaited.

### Upgrade Instructions

1. Run `.hermit/bin/hermitd-run settings-edit .hermit/config.json get send`. When it already has `operator_question`, with any value, skip this step. Otherwise write one `upgrade-attempt note` with `maintainer_only: true`, in plain words, and change no setting. Approval questions that someone asks for in chat are now asked and answered in that chat, by anyone who may approve, and everyone in the chat sees them. Questions already waiting stay on the host. An agent whose setup chose to stay on the host looks the same as one where nobody chose, because that answer was never saved, so this reaches both. To keep approvals on the host, tell the agent "keep approval questions on the host only" or run `hermitd run settings-edit .hermit/config.json set send.operator_question '["host"]'`. That covers new questions: one already asked in a chat stays visible and can still be answered there.
