### Changed

- The outside alarm's calls now stop while Claude Code reports a question or screen open in the agent's terminal, which holds back chat messages, and start again once it closes. A permission prompt doesn't stop them. `hermitd doctor` shows `last=dialog_open`. Have the outside service warn once a call is 15 minutes late, so a quick look at a screen there doesn't set it off
