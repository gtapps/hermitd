### Added

- Eval cases can test your own agent. `hermitd-run eval-workspace` now also builds `plugins/agent/` from `INSTRUCTIONS.md`, `CLAUDE.md` and its imports, the resident prompt, your voice or output style, and your groups, grants, routes and channel settings. A case names who is asking, so you can check that an operator gets something and a member does not. The build prints invented people to use, one for each of your groups. Your real ids stay in the copy and in local reports, which Git ignores; tokens are not copied.
- Two example cases for that, `example-operator` and `example-member`, in every eval workspace.

### Changed

- `eval-workspace` prints a run command that builds the workspace again first, so cases never test an old copy. It needs `claude` on the path, and stops with the file's name when it cannot read one or finds a credential in it.
- Existing eval cases stay as they are and keep running without access rules. [Move one over](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/agent-evals.md#cases-written-before-pluginsagent) to use them.
