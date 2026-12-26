// Suppress EPIPE errors (e.g. when stdout pipe closes early in tests)
process.stdout.on('error', () => {});

// PreToolUse hook: refuses the Claude Code page calls that create or change a
// claude.ai page, its data, comments or files, and leaves the reads alone. Two
// settings ask for that:
//   artifacts.backend  names another server, so nothing may land on claude.ai.
//     Any session in the folder: an attended one publishing is the same leak.
//   artifacts.delivery `file` with the dashboard off. Only the agent's own
//     session: a person's own session here is theirs to publish from.
//
// A hook, not permissions.deny: a deny rule cannot match a built-in publish that
// leaves `action` out, which is its default. Claude Code hands the claude-artifacts
// server's tools to this hook under the same three names and actions, so new tools
// there need no entry here.
//
// Fail-open on an unreadable payload or an error; missing config means defaults.

import { hermitDir } from './lib/cc-compat';
import { foreignArtifactBackend, publishesToClaude, readSettledConfig } from './lib/config-read';
import { launchedAsResident } from './lib/guest-marker';
import { runHook } from './lib/hook-input';

const WRITE_ACTIONS: Record<string, readonly string[]> = {
  Artifact: ['publish', 'delete'],
  ArtifactData: ['set', 'update', 'delete', 'str_replace', 'batch'],
  ArtifactComments: ['reply', 'resolve'],
};

function main(payload: any): void {
  const toolName = payload && typeof payload.tool_name === 'string' ? payload.tool_name : '';
  const input = payload?.tool_input && typeof payload.tool_input === 'object'
    ? payload.tool_input
    : {};
  const action = input.action ?? (toolName === 'Artifact' ? 'publish' : '');
  if (!WRITE_ACTIONS[toolName]?.includes(action)) return;

  const config = readSettledConfig(hermitDir());
  if (publishesToClaude(config)) return;
  const backend = foreignArtifactBackend(config);
  const { delivery, dashboard } = config.artifacts;
  const attach = launchedAsResident() && (backend === null || (delivery === 'file' && !dashboard));
  if (backend === null && !attach) return;

  const filePath = typeof input.file_path === 'string' ? input.file_path : '';
  process.stderr.write(attach
    ? 'This agent\'s artifacts.delivery is "file": it reads claude.ai pages but does not create or change them. '
      + `Do not retry. Attach ${filePath || 'the file'} to the reply instead.\n`
    : `This hermit's artifacts.backend is "${backend}". Do not retry ${toolName}. `
      + `Publish with that server's own MCP tools (mcp__${backend}__*) following its instructions.`
      + `${filePath ? ` ${filePath} is the content to publish.` : ''}\n`);
  process.exit(2);
}

runHook(main);
