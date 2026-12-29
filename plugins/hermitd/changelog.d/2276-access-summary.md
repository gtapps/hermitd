### Added

- `hermitd run access .hermit people` lists everyone the settings and channels name, every list each person is on, who can write, who can approve tool use, and what could not be read. `--table` prints it as a Markdown table. In chat it takes the `detail:technical` right.
- A [prompt for a one-page access summary](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/package-for-a-lab.md#what-the-clients-it-will-ask) that a client's IT can read, with the steps to stop the agent and to remove someone.

### Changed

- "What can you access, and who controls you?" also covers connected tools, who controls the agent, who can approve and how to stop it, for someone with the `detail:technical` right in a private chat. A group still gets a general answer.

### Fixed

- A chat member without the right could read the settings or the approval routes when the command was wrapped in `$(…)`, backticks or parentheses.
