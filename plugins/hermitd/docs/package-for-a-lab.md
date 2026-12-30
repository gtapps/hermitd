# Package your agent for a lab

Package behavior that several agents share and keep client decisions in each project. For the [weekly report](build-your-agent.md#weekly-client-report), ship the drafting skill and fictional test cases together. Keep real notes, drafts, credentials, the review chat and the schedule with each client. When moving a local skill into a plugin, update the existing routine to use the installed `<plugin>:client-report` name and repeat the trial on one test agent before rollout.

## What to ask the client for first

The client's other teams usually own these, and they can take weeks to arrive. Request them in the first week, each with a named owner on the client's side:

- **Data:** read-only access to what the agent will work from.
- **Systems:** an account or other access for each system the agent uses, and its traffic limits.
- **Test cases:** about five real ones, written by the person who does the work today. Keep them with the client, not in the shared plugin.
- **A place to run:** a machine that stays on, with [Docker or tmux](always-on.md#docker-vs-tmux).
- **Transcripts and logs:** how long they may be kept and who may read them. See [what is recorded](opentelemetry.md#what-hermit-already-records).
- **Security requirements:** in writing.
- **The chat:** where the agent answers, and who may write to it there.
- **Approvals:** who may [approve its actions](access-model.md#approvers).
- **The Claude account:** which plan or API account the agent [runs on](always-on.md#account-and-sign-in).

Let the agent draft beside the person before it acts alone, as in the [weekly report](build-your-agent.md#weekly-client-report). Why ask early: [Don't let infrastructure slow down your agent build](https://claude.com/resources/articles/dont-let-infrastructure-slow-down-your-agent-build).

## One repository per client agent

Each agent lives in its own folder with [its own Git repository](backup.md), saved each night, and works on projects from there. Give each client's agent its own private repository and never share one between clients. Set [`backup.remote`](backup.md#a-copy-off-the-machine) when the client agrees to a copy off the machine. What several clients share goes in a plugin, as below.

## 1. Package your customizations as a plugin

Put your skills, subagents, hooks and MCP servers in one or more Claude Code plugins. See [Building a Reusable Agent Plugin](build-your-agent.md#building-a-reusable-agent-plugin) for how a plugin layers on hermitd core, and [Plugins](https://code.claude.com/docs/en/plugins) for the format. Add [evals](extension-contract.md#evals) so you can prove a release works before clients get it.

## 2. Publish a private marketplace and pin versions

Keep a marketplace in a repository you own. Pin each plugin entry to a tag or commit, and use separate marketplaces or refs as release channels (for example a canary channel for your own test agent and a stable one for clients). See [Plugin marketplaces](https://code.claude.com/docs/en/plugin-marketplaces) for sources, `ref` and `sha` pinning, private repositories and release channels. Run `claude plugin validate <marketplace dir>` before you push.

## 3. Point each agent at it

Choose one route per agent:

- **Managed settings**, when you control the machine or image: register the marketplace with `extraKnownMarketplaces`, turn plugins on with `enabledPlugins`, and restrict sources with `strictKnownMarketplaces`. See [Settings](https://code.claude.com/docs/en/settings) and [Plugin marketplaces](https://code.claude.com/docs/en/plugin-marketplaces).
- **Docker agents through hermitd**: add `<plugin> <your-org>/<your-marketplace-repo>` with `/hermitd:hermit-settings docker`. The constraints of `docker.recommended_plugins` and the `strictKnownMarketplaces` allowlist are in [Recommended plugins](recommended-plugins.md).

## 4. Seed container images

For images that should start without cloning marketplaces at runtime, install your plugins into a directory at build time and point `CLAUDE_CODE_PLUGIN_SEED_DIR` at it at runtime. Seeded plugins still need to be enabled. See [Plugin marketplaces](https://code.claude.com/docs/en/plugin-marketplaces) for the procedure, and put the build steps in your [container customizations](always-on.md#customizing-the-container).

## 5. Roll out

Move the stable channel's ref to release. Agents pick up the new version on their next plugin update. Rerun your evals after every hermitd upgrade as well, since your plugins depend on core, and after a [model change](always-on-ops.md#move-to-a-new-model-and-back). Mods stay per agent; see [Mods](mods.md).

## Watching an agent from outside the chat

Until you choose a chat for them, technical alerts, spending, the agent's questions, maintenance notes and sign-in requests [wait on the host](config-reference.md#access-and-delivery). A lab that stays out of the client's chat finds out in other ways:

- **The agent is down:** set up an [outside alarm](always-on.md#outside-alarm) to cover power and network loss. For a local check, run [`hermitd status --json`](always-on.md#quick-status) there on a schedule of your own and act when `transport` is `down`; `up` means its session or container is there, not that it answers. Do not go by whether [`telemetry_export`](config-reference.md#telemetry_export) reports arrive: the watchdog sends them, once a day by default, also while the agent is dead, and no field in them says that it is. They also stop when only the watchdog or your webhook has a problem.
- **It is signed out:** the request waits on the host. `telemetry_export` reports count recent sign-in failures. See [login renewal](always-on-ops.md#6-login-renewal).
- **It is over budget:** set a [`budget`](config-reference.md#budget). The `telemetry_export` reports carry its spending.
- **It noticed something itself:** [`push_notifications`](config-reference.md#top-level-keys) can reach your phone when no channel is enabled, but not while the agent is signed out.
- **What it did, step by step:** Claude Code exports its own telemetry to a collector you run. See [OpenTelemetry](opentelemetry.md) for an agent, and Claude Code's [monitoring docs](https://code.claude.com/docs/en/monitoring-usage).

## What the client's IT will ask

Before it accepts an agent, a company's IT asks what it can reach, with whose accounts, who controls it, how to stop it and how to remove someone. The agent writes that page and you check it. It also works for your own agent, when you want to see who can use it.

Open the running agent with `hermitd attach` or in the Claude app and send this. A second session in the same folder may have other tools.

```text
Write a one-page access summary (at most 400 words) of this agent for [who will read it, such as our client's IT], in [language], as .claude.local/access-summary.md. They have never used hermitd: say "the agent" and explain each term.

Read the real settings. Run `.hermit/bin/hermitd-run access .hermit people` for who is named and what is not known, `access .hermit show <channel>:<chat id>` for the rights in a chat, and `access .hermit routes` for where approval questions go. For a channel not known because of `plugin_access_script`, run `.hermit/bin/hermitd-run channel-access .hermit show <channel> <chat id>` for each of its chats you know, and say that other chats may exist. For connected tools use your own tool list; if that is not enough, `jq -r '.mcpServers | keys[]' .mcp.json` prints only the server names. Never run `claude mcp list` or `claude mcp get`, and never open a file that can hold keys (`.mcp.json`, `.env`, `~/.claude.json`, a settings file, `.hermit/config.json` or a tool's own config), not even to mask its output.

For the network limit and the permission rules, run `jq '{sandbox, autoMode, deny: .permissions.deny, ask: .permissions.ask}' .claude/settings*.json ~/.claude/settings.json .hermit/claude-settings.json /etc/claude-code/managed-settings.d/*.json`; some of these files may not exist. For `routines`, `monitors` and `artifacts`, run `.hermit/bin/hermitd-run settings-edit .hermit/config.json get <name>`.

Cover, in this order:
1. Date, and what the agent is for.
2. What it can reach: connected tools you see in this session, command-line tools, browser logins, folders, and whether the network is limited.
3. Whose account each one uses. Write "not known, ask whoever set it up" unless a setting or a person told you.
4. Who controls it, in four separate lines: who can ask for work, whose messages it only reads, what starts work without a request (routines, watches), and who can approve. Someone who cannot write to the agent may still approve tool use.
5. Limits. Say "enforced" only for a rule that blocks the action: a permission rule, a right, a network limit. A saved auto mode rule is "enforced in auto mode only". A line in INSTRUCTIONS.md, a skill or a chat is "only instructed".
6. How to stop it and how to remove someone, from the section "What the client's IT will ask" in package-for-a-lab.md.

Name a key or password only by what it is for. Write "not known" for anything you could not read, never "none". Leave out every right that `show` marks `"from": "default"`.

When the text is finished, run `.hermit/bin/hermitd-run access .hermit people --table >> .claude.local/access-summary.md` and leave that table as it is. If `artifacts.delivery` in the config is `link`, also publish the finished file with the configured `artifacts.backend`, always as a new page and never over an earlier one, and give me the link. If that fails, keep only the file. Then tell me which lines I should check. Do not send the page to a chat.
```

The page is a file in the agent's folder. With [page delivery](config-reference.md#artifacts) set to `link` it is also a new private artifact, which opens only for the holder of the agent's Claude account until they share it; with another `backend`, that server decides who can open it.

Read the page before you send it. The agent cannot see everything, so add these yourself:

- the account behind each tool, and what that account may do;
- each key you put in `.env`, by what it is for;
- tools that only a helper or a script uses.

The table names people by their id in each channel. Make a new page after a change: this one describes a single day.

**Stop the agent**

1. `!pause` in chat, from someone who may, stops new work. `hermitd stop` on the host stops the agent.
2. To make sure it cannot act even if someone starts it, sign its Claude account out or revoke its key, then revoke each tool's account or key at that tool.

**Remove someone**

1. Take them out of the chat or the company's chat account.
2. Ask the agent to remove them from every list the table shows for them: `allowed_users`, `operators`, groups, rights, the senders of each chat and `browser.admins`. If they are the only sender named in a chat, name someone else there first or turn that chat off: the last name cannot be removed.
3. If the table lists them as `paired approver`, even on a channel that is off, ask the agent to unpair them too. This is a separate list: someone who can no longer write to the agent can still approve.
4. If they used the connector, run `hermitd connector list` and `hermitd connector revoke <id>` on the host. If they had access to the host, remove that as well.
5. Restart the agent with `hermitd restart`. Until then a channel can go on using its old list.
6. Run `hermitd run access .hermit people --table` again. They should be gone.
