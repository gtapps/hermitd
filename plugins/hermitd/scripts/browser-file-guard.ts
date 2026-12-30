import fs from 'node:fs';
import path from 'node:path';

// Native Read denies also hide the key from sandboxed agent-browser. Keep this
// independent of settings startup since Grep and Glob lack path filters in hooks.
try {
  const { cwd, tool_name: tool, tool_input: input } = await Bun.stdin.json();
  const file = path.resolve(cwd ?? process.cwd(), input.file_path ?? input.path ?? '.');
  const vault = /\/(?:\.agent-browser\/auth|\.claude(?:\.local)?\/browser\/(?:vault(?:\.key)?|profile\/Default\/Login Data[^/]*))(?:\/|$)/;
  const parent = /\/(?:\.agent-browser|\.claude(?:\.local)?\/browser(?:\/profile(?:\/Default)?)?)$/;
  let real = file;
  try { real = fs.realpathSync(file); } catch {}
  if ([file, real].some(name => vault.test(name) || (tool !== 'Read' && parent.test(name)))) {
    console.log(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Use browser-list-logins for saved login metadata.',
    } }));
  }
} catch { /* A failed guard must leave ordinary reads available. */ }
