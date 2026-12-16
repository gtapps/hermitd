import fs from 'node:fs';
import path from 'node:path';

const operatorVerbs = ['start', 'status', 'stop', 'gc'];
const legacy = new Set(operatorVerbs.map(verb => 'Bash(.hermit/bin/hermitd-run rc-server ' + verb + ')'));

export function permissionDiff(allow: readonly string[], devScript: string, optIn: boolean, sweep: boolean) {
  // Avoid wildcard or ambiguous permission syntax. For unusual install paths
  // have the operator use the native per-call prompt instead.
  if ((optIn || sweep) && (!path.isAbsolute(devScript) || !/^[a-zA-Z0-9_/.@+-]+$/.test(devScript))) {
    throw new Error('unsupported_plugin_path');
  }
  const exact = (verb: string) => 'Bash(bun ' + devScript + ' ' + verb + ')';
  const wanted = [
    ...(optIn ? operatorVerbs.map(exact) : []),
    ...(sweep ? [exact('sweep')] : []),
  ];
  return {
    remove: [...new Set(allow.filter(rule => legacy.has(rule)))],
    add: wanted.filter(rule => !allow.includes(rule)),
  };
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length || !['legacy-only', 'gate', 'gate-and-sweep'].includes(mode)) {
    console.log(JSON.stringify({ error: 'usage' }));
    process.exit(1);
  }
  const devScript = path.join(import.meta.dir, 'rc-server.ts');
  const files = ['.claude/settings.json', '.claude/settings.local.json'];
  try {
    const current = files.map(file => {
      let settings;
      try {
        settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      const allow = settings?.permissions?.allow ?? [];
      if (!Array.isArray(allow) || allow.some(rule => typeof rule !== 'string')) throw new Error('invalid_allow_list');
      return allow as string[];
    });
    const combined = current.flat();
    const { add } = permissionDiff(combined, devScript, mode !== 'legacy-only', mode === 'gate-and-sweep');
    console.log(JSON.stringify({
      files: Object.fromEntries(files.map((file, i) => [
        file, { remove: permissionDiff(current[i], devScript, false, false).remove, add: i === 1 ? add : [] },
      ])),
    }));
  } catch {
    console.log(JSON.stringify({ error: 'cannot_plan_permission_diff' }));
    process.exitCode = 1;
  }
}
