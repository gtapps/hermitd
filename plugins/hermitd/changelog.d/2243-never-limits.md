### Changed

- Limits saved with `/hermitd:hermit-settings rules` (`soft_deny` and `hard_deny`) now also apply to the helpers the agent launches on its own machine. Rules saved before this release reach helpers launched after the agent's next start. Helpers on another machine and sessions opened through the Remote Control gate do not get them. [Where a limit goes](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/how-to-use.md#where-a-limit-goes) explains the choice between a saved rule, `CLAUDE.md` and `INSTRUCTIONS.md`.
