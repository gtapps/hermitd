# Mods

A mod is one of the agent's own Claude Code plugins with a hooks module, kept in the agent's mod marketplace at `.claude/mods/<name>`. Use one when a chat command should answer without a model turn, or when Claude Code's behavior in the agent's session should change. For lighter commands that members can also run, use a [script command](how-to-use.md#your-own-chat-commands) instead.

For example, a command that checks whether a [weekly report](build-your-agent.md#weekly-client-report) is ready can be a script that checks the two files. Drafting the report needs a skill. Choose a mod if the command needs access to session events through the [hooks API](https://code.claude.com/docs/en/hooks).

See [Plugins](https://code.claude.com/docs/en/plugins) and the [plugins reference](https://code.claude.com/docs/en/plugins-reference) for the plugin format.

## Install and remove

Ask the agent to write the mod. It puts every file into one call:

```bash
.hermit/bin/hermitd-run mod-install <name> --bundle-stdin [--chat-command]
```

The call validates the mod with `claude plugin validate`, pins it, installs it in the mod marketplace and queues a plugin reload, so nobody types `/reload-plugins`. `--chat-command` also registers it as a chat command. `.hermit/bin/hermitd-run mod-remove <name>` uninstalls the mod and leaves its files.

Both verbs run only from the operator's own turn, at the terminal or in their own chat. Anything else is refused. They are part of the [extension contract](extension-contract.md#hermitd-run-verbs).

## Pins

Each mod is pinned as a whole folder. A mod changed by any route other than `mod-install` stays off until a review approves it. The pin, the review and the undo command are described in [Mod pins](security.md#mod-pins).

## Chat commands

Only controllers may run mod commands. They run after the current turn, and their output enters the session's transcript. A small mod can register a command and return text:

```ts
import type { Register } from 'claude-code';
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e);
    await $.command.register({ name: 'issues', description: 'List issues' });
    return result;
  });
  on('command.run', { command: 'issues' }, async () => ({ text: 'No issues' }));
};
```

An entry with no `script` runs a command from a mod, a plugin or the agent's own user commands; [Claude Code built-ins are refused](config-reference.md#chat_commands).

For a helper-owned conversation, use `"issues": { "session": "helper" }` in `chat_commands` to run the command in that helper. A local helper answers without a model turn only when the hermitd plugin and its mod are loaded where it runs. Cloud helpers answer through their model.

## Shipping a mod to other agents

A mod lives in one agent's folder. To give the same behavior to several agents, package it as a regular plugin in your own marketplace instead; see [Package your agent for a lab](package-for-a-lab.md).
