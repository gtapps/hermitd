// The `hermitd` command table: the one list of commands and subcommands. The CLI reads its
// verbs, name resolution, usage lines and `--help` text from here, so an entry needs its
// summary to exist at all.

interface SubcommandHelp {
  summary: string;
  /** What follows the subcommand, e.g. `<code> [--name <name>]`. */
  args?: string;
  notes?: string[];
  example?: string;
}

interface CommandHelp {
  summary: string;
  /** What follows the command. Defaults to `[name]`, plus the subcommand names when it has any. */
  args?: string;
  notes?: string[];
  example?: string;
  subs?: Record<string, SubcommandHelp>;
  /** Run by setup, not by operators: left out of the `hermitd --help` list. */
  internal?: true;
}

const AUDIT_NOTES = ['--days N       days to look back, 1 to 365 (default 14)', '--json         print the report as JSON',
  '--model <m>    Claude model for the audit', '--effort <e>   effort level for the audit'];
const RESTART_NOTES = ['Keeps the conversation unless you pass --fresh.', '--fresh   start a new conversation', '--build   rebuild the image first (Docker only)'];
const IGNORE_SIZE = '--ignore-size   keep this terminal from resizing the session';

export const COMMANDS: Record<string, CommandHelp> = {
  list: { summary: 'List every agent on this host', args: '[--json]' },
  status: { summary: 'Show whether an agent is running and what it is working on', args: '[name] [--json]' },
  start: {
    summary: 'Start an agent', args: '[name] [--resume [<session-id>]] [--no-tmux] [--build]',
    notes: ['--resume    continue the last conversation, or the given one (no session id on Docker)', '--no-tmux   run it in this terminal, always as a new conversation (not for Docker)',
      '--build     rebuild the image first (Docker only)'],
  },
  stop: { summary: 'Stop an agent after it closes its session', args: '[name] [--force]', notes: ['--force   stop now, without the graceful close'] },
  restart: { summary: 'Stop an agent and start it again', args: '[name] [--fresh] [--build]', notes: RESTART_NOTES },
  attach: { summary: "Open the agent's terminal session (detach with Ctrl+B, then D)", args: '[name] [--ignore-size]', notes: [IGNORE_SIZE] },
  agents: { summary: "Open Claude Code's agent view for an agent", args: '[name] [args]', notes: ['Other arguments go to `claude agents`.'] },
  update: {
    summary: 'Update the plugins and Claude Code, then restart the agent',
    args: '[name] [--actor kind:id] [--dry-run] [--yes] [--no-cc-update] [--plugins-only | --cc-only]',
    notes: ['--dry-run        show the plan and change nothing', '--yes, -y        skip the confirmation',
      '--no-cc-update   leave Claude Code as it is (not for Docker)', '--plugins-only   update only the plugins (Docker only)',
      '--cc-only        update only Claude Code (Docker only)', '--actor kind:id  who asked, for the update record'],
  },
  doctor: {
    summary: 'Check an agent for problems', args: '[name] [--fix] [--full] [--json]',
    notes: ['--fix    offer the available repairs, such as a Bun upgrade or a pending Docker review',
      '--full   print every check, then the problems again', '--json   print the full report as JSON'],
  },
  backup: {
    summary: 'Put a whole agent in one file, or check such a file', args: 'create|verify [args]',
    notes: ['Not the nightly save: see `hermitd run backup status` for that.'],
    subs: {
      create: {
        summary: 'Put the agent, its secrets, memory and Git history in one checked file', args: '[name] [--output <file or folder>] [--json]',
        notes: ['--output <path>   where to put it (default: this folder); never in an agent or a Git repository', '--json            print one JSON object',
          'The file can hold sign-ins, keys and conversations: protect it like the agent\'s folder. A Docker agent must be running.'],
        example: 'hermitd backup create my-agent --output ~/backups',
      },
      verify: { summary: 'Check that a file is complete, without restoring it', args: '<file> [--json]', notes: ['--json   print one JSON object'] },
    },
  },
  restore: {
    summary: 'Bring an agent back from a backup file, in a new folder', args: '<file> --target <new folder> [--json]',
    notes: ['--target <folder>   a new or empty folder; nothing is ever overwritten', '--json              print one JSON object', 'Starts nothing. It prints the next steps.'],
    example: 'hermitd restore my-agent-20261230T101500Z.tar.gz --target ~/agents/my-agent',
  },
  prune: {
    summary: 'Forget agents whose folder is gone, with their saved approvals and credentials', args: '[name]',
    notes: ['With a name or a folder path, forgets that agent even when its folder still exists.',
      "Deletes the agent's Docker approvals and credproxy secrets on this host. Its folder is not touched."],
  },
  docker: {
    summary: "Manage an agent's Docker container",
    subs: {
      up: {
        summary: 'Start the container', args: '[--resume] [--build | --no-build] [args]',
        notes: ['--resume     continue the last conversation', '--build      rebuild the image first', '--no-build   never build an image',
          'Other arguments go to `docker compose up`.'],
      },
      down: { summary: 'Stop the container', args: '[--force]', notes: ['--force   stop now, without the graceful close'] },
      attach: { summary: "Open the agent's terminal session in the container", args: '[--ignore-size]', notes: [IGNORE_SIZE] },
      agents: { summary: "Open Claude Code's agent view in the container", args: '[args]', notes: ['Arguments go to `claude agents`.'] },
      bash: { summary: 'Open a shell in the container', args: '[args]', notes: ['Arguments go to `/bin/bash`.'], example: 'hermitd docker bash -c "claude --version"' },
      login: { summary: 'Sign the agent in to Claude' },
      'setup-token': { summary: 'Create a long-lived login token and restart the agent with it' },
      logs: { summary: 'Show the container logs', args: '[args]', notes: ['Arguments go to `docker compose logs`.'], example: 'hermitd docker logs -f' },
      restart: { summary: 'Restart the container', args: '[--fresh] [--build]', notes: RESTART_NOTES },
      update: {
        summary: 'Same as `hermitd update` for a Docker agent', args: '[--actor kind:id] [--dry-run] [--yes] [--plugins-only | --cc-only]',
        notes: ['See `hermitd update --help` for the flags.'],
      },
      doctor: {
        summary: "Print the container's health checks as JSON", args: '[rebuild [<version>] | evolve <version>]',
        notes: ['rebuild [<version>]   rebuild the image, with that Claude Code version when given, and start it',
          'evolve <version>      have the running agent finish its upgrade to that version'],
      },
    },
  },
  pause: {
    summary: 'Pause or resume an agent without stopping it',
    subs: {
      on: { summary: 'Pause until you resume it' },
      off: { summary: 'Resume' },
      snooze: { summary: 'Pause for a while', args: '<duration>', notes: ['<duration>   a number and s, m, h or d'], example: 'hermitd pause snooze 2h' },
      status: { summary: 'Show whether it is paused' },
    },
  },
  watchdog: {
    summary: 'Manage the timer that restarts a dead agent',
    subs: {
      run: { summary: 'Run one check now, and restart the agent if it is dead' },
      install: { summary: 'Install the timer on this host (not for Docker)' },
      uninstall: { summary: 'Remove the timer from this host (not for Docker)' },
    },
  },
  skills: {
    summary: 'Manage the skills the agent wrote for itself',
    subs: {
      status: { summary: 'Count learned skills and show recent changes', args: '[--skill <skill>]', notes: ['--skill <skill>   show one skill'] },
      restore: { summary: 'Bring an archived skill back', args: '<skill>' },
      archive: { summary: 'Set a skill aside', args: '<skill>' },
      pin: { summary: 'Keep a skill as it is', args: '<skill> [--origin <text>]', notes: ['--origin <text>   note who asked for the pin'] },
      unpin: { summary: 'Release a pinned skill', args: '<skill>' },
      rollback: { summary: 'Go back to the previous version of a skill', args: '<skill>' },
    },
  },
  run: {
    summary: "Run one of the agent's scripts", args: '[name] <script> [args]',
    notes: ["`hermitd run [name] <script> --help` asks the agent's own copy of the script, so a Docker agent must be running."],
    example: 'hermitd run task --help',
  },
  credproxy: {
    summary: 'Give a Docker agent access to a service without showing it the secret',
    notes: ['Changes apply at the next `hermitd restart`.'],
    subs: {
      map: {
        summary: "Add a secret to the agent's requests to one host",
        args: '<host> --header <header> --secret <secret> [--prefix <text> | --basic-user <user>]',
        notes: ['--header <header>     request header that carries the secret', '--secret <secret>     name of the secret, saved with `credproxy set`',
          '--prefix <text>       text before the value', '--basic-user <user>   send it as a Basic sign-in for this user'],
        example: "hermitd credproxy map api.example.com --header Authorization --secret example --prefix 'Bearer '",
      },
      unmap: { summary: 'Remove a host', args: '<host> [--header <header>]', notes: ['--header <header>   remove only that header'] },
      local: { summary: 'Serve a mapped host on a local port in the container', args: '<host> <port>|off' },
      status: { summary: 'List mapped hosts and which secrets have a value' },
      set: { summary: 'Save a secret, typed at the prompt or read from stdin', args: '<secret>' },
      unset: { summary: 'Delete a saved secret', args: '<secret>' },
      render: { summary: 'Rewrite the proxy files (start, restart and update do this)' },
    },
  },
  connector: {
    summary: 'Let people reach the agent from their own AI app',
    subs: {
      enable: {
        summary: 'Turn the connector on or change its settings',
        args: '--public-url <url> [--port <n>] [--wait-seconds <n>] [--rate-per-hour <n>] [--event-host <host>]...',
        notes: ['--public-url <url>    public https address (kept from last time when left out)', '--port <n>            local port (default: the first free one)',
          '--wait-seconds <n>    how long one call waits for a reply by default', '--rate-per-hour <n>   messages one person may send in an hour',
          '--event-host <host>   host allowed to receive events; repeat it, or `none` to clear', 'Changes apply at the next `hermitd restart`.'],
        example: 'hermitd connector enable --public-url https://agent.example.com',
      },
      disable: { summary: 'Turn the connector off at the next restart and keep the pairings' },
      status: { summary: 'Show the connector settings and server state' },
      pair: {
        summary: 'Approve the pairing code a person sees in their app', args: '<code> [--name <name>]',
        notes: ['--name <name>   label for this person'], example: 'hermitd connector pair ABCD2345 --name Ana',
      },
      list: { summary: 'List paired people and their ids' },
      revoke: { summary: 'Remove one paired person', args: '<id>' },
      render: { summary: 'Rewrite the connector server file (start and restart do this)' },
    },
  },
  approve: {
    summary: 'Review and approve pending Docker changes', args: '[name] [--preview | --expect <fingerprint> --by <person> --via <tool>] [--json]',
    notes: ['Without flags, a person reviews the changes and answers in this terminal.', '--preview                show what approval would ask about and its fingerprint; approves nothing',
      '--expect <fingerprint>   approve exactly what that preview showed, after a person said yes in another tool',
      '--by <person>            who said yes, as the tool reports it (saved, not verified)', '--via <tool>             the tool that took the yes',
      '--json                   print one JSON object, with names only and the next step'],
    example: 'hermitd approve --preview --json',
  },
  setup: { summary: "Open Claude Code in this folder to run one of hermitd's setup skills", args: '[skill]', example: 'hermitd setup channel-setup' },
  mcp: {
    summary: 'Serve agent status to other tools over MCP', args: 'serve [--roots <dir,dir>]',
    subs: {
      serve: {
        summary: 'Run the MCP server on stdin and stdout', args: '[--roots <dir,dir>]',
        notes: ['--roots <dir,dir>   agent folders to expose (default: HERMIT_MCP_ROOTS)'],
      },
    },
  },
  audit: { summary: 'Report what to change in an agent', args: '[name] [--days N] [--json] [--model <m>] [--effort <e>]', notes: AUDIT_NOTES },
  install: { summary: 'Install the hermitd command and register this agent', internal: true },
  register: { summary: 'Add this agent to the host list', internal: true },
};

const ALIASES = 'Aliases: up = start, down = stop';
const listed = Object.entries(COMMANDS).filter(([, command]) => !command.internal);
export const USAGE = `Usage: hermitd ${listed.map(([verb]) => verb).join('|')} [name] [args]\n${ALIASES}`;

const subNames = (verb: string): string[] => Object.keys(COMMANDS[verb]?.subs ?? {});
export const isCommand = (verb: string): boolean => Object.hasOwn(COMMANDS, verb);
export const isSubcommand = (verb: string, arg: string): boolean => subNames(verb).includes(arg);

/** The one-line usage a refusal prints. */
export function usage(verb: string): string {
  if (!isCommand(verb)) return USAGE;
  const subs = subNames(verb);
  return `Usage: hermitd ${verb} ${COMMANDS[verb].args ?? (subs.length ? `[name] ${subs.join('|')} [args]` : '[name]')}`;
}

function rows(entries: [string, string][]): string[] {
  const width = Math.max(...entries.map(([name]) => name.length));
  return entries.map(([name, summary]) => `  ${name.padEnd(width)}   ${summary}`);
}

function page(usageLine: string, { summary, notes, example }: SubcommandHelp, subs: string[] = []): string {
  return [usageLine, '', summary, ...(notes?.length ? ['', ...notes.map(note => `  ${note}`)] : []),
    ...(subs.length ? ['', 'Subcommands:', ...subs] : []), ...(example ? ['', `Example: ${example}`] : [])].join('\n');
}

/** The `--help` answer. The subcommand comes first or after an agent name. */
export function help(verb?: string, args: string[] = []): string {
  if (verb === undefined || !isCommand(verb)) {
    return [`Usage: hermitd <command> [name] [args]`, '', 'Commands:', ...rows(listed.map(([name, { summary }]) => [name, summary])), '', ALIASES,
      '[name] is an agent from `hermitd list`; without it, the agent of the current folder.', 'Run `hermitd <command> --help` for one command.'].join('\n');
  }
  const command = COMMANDS[verb];
  const sub = args.slice(0, 2).find(arg => isSubcommand(verb, arg));
  if (sub !== undefined) {
    const entry = command.subs![sub];
    return page(['Usage: hermitd', verb, ...(['mcp', 'backup'].includes(verb) ? [] : ['[name]']), sub, ...(entry.args ? [entry.args] : [])].join(' '), entry);
  }
  const subs = Object.entries(command.subs ?? {});
  return page(usage(verb), command, subs.length ? [...rows(subs.map(([name, { summary }]) => [name, summary])), '',
    `Run \`hermitd ${verb} <subcommand> --help\` for one of them.`] : []);
}
