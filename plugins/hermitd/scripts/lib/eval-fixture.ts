// The resident scaffold and YAML spelling shared by `claude plugin eval` cases:
// the maintainers' generators under evals/_generators/ and the builders' eval
// workspace (scripts/eval-workspace.ts) both write cases with these, so the two
// cannot drift.

import path from 'node:path';

/** Prefix every non-blank line, as YAML block scalars need. */
export function indent(s: string, n = 4): string {
  const pad = ' '.repeat(n);
  return s.split(/(?<=\n)/).map(l => (l.trim() ? pad + l : l)).join('');
}

/** A single-quoted YAML scalar. */
export function yq(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

/** config.json as config-write.ts writes it. */
export const configJson = (v: object) => JSON.stringify(v, null, 2) + '\n';

/** Bash lines that write each file through a quoted heredoc, in path order. */
export function heredocs(files: Record<string, string>): string[] {
  return Object.keys(files).sort().flatMap(p => {
    // Without a final newline the delimiter lands on the last content line and the heredoc swallows the rest of the script.
    if (files[p] && !files[p].endsWith('\n')) throw new Error(`heredocs: ${p} must end with a newline`);
    return [`mkdir -p "${path.dirname(p)}"`, `cat > '${p}' <<'HERMIT_FIXTURE'\n${files[p]}HERMIT_FIXTURE`];
  });
}

/**
 * scaffold.sh for a resident install: the live TASKS.md template, `config`, the plugin
 * files named in `copies` (copied at run time), and fixture files. `pluginRel` is the
 * hermitd plugin root relative to the folder holding the script.
 */
export function residentScaffold(config: object, fixtures: Record<string, string> = {}, copies: [string, string][] = [], pluginRel = '../../..'): string {
  const files = { 'memory/MEMORY.md': '', ...fixtures };
  const sh = ['#!/usr/bin/env bash', '# Seeds a resident hermit state dir for this case (runs only with --scaffold).', 'set -e',
    'here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"', 'mkdir -p .hermit/tasks .hermit/state',
    `cp "$here/${pluginRel}/state-templates/TASKS.md.template" .hermit/TASKS.md`,
    // Stamp the loaded plugin version so the real SessionStart hook injects no upgrade notice.
    String.raw`ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/` + pluginRel + '/.claude-plugin/plugin.json" | head -1)',
    // Unquoted heredoc, so bash expands $ver and only $ver. One line per setting keeps the scripts short.
    'cat > .hermit/config.json <<HERMIT_CONFIG\n{\n' + Object.entries(config).filter(([, value]) => value !== undefined).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},\n`).join('').replaceAll('$', '\\$')
      + '  "_hermit_versions": {"hermitd":"$ver"}\n}\nHERMIT_CONFIG'];
  for (const [src, dst] of copies) sh.push(`mkdir -p "${path.dirname(dst)}"`, `cp "$here/${pluginRel}/${src}" "${dst}"`);
  sh.push(...heredocs(files));
  return sh.join('\n') + '\n';
}
