import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const script = path.resolve(import.meta.dir, '../../scripts/graphify-refresh.sh');

test('graph refresh skips only successful, unchanged targets with intact outputs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-refresh-'));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text, { mode: 0o755 });
  };
  const run = (cmd: string[], env: Record<string, string> = {}): string[] => {
    const result = Bun.spawnSync(cmd, { cwd: root, env: { ...process.env, PATH: root + ':' + process.env.PATH, GRAPHIFY_FORCE: '', GRAPHIFY_VIZ_NODE_LIMIT: '', XDG_CONFIG_HOME: path.join(root, 'graphify-out/config'), ...env } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().match(/^updated .+$/gm) ?? [];
  };
  const refresh = (env?: Record<string, string>) => run(['bash', script], env);
  try {
    write('.gitignore', 'graphify-out/\n');
    write('plugins/demo/.claude-plugin/plugin.json', '{}');
    write('plugins/demo/main.ts', 'original');
    write('graphify', `#!/bin/bash
if [ "$1" = --version ]; then echo "\${VERSION:-1}"; exit; fi
echo "updated \${PWD##*/}"
[ "\${FAIL:-}" != "\${PWD##*/}" ] || exit 1
mkdir -p graphify-out
touch graphify-out/{graph.json,graph.html,GRAPH_REPORT.md,manifest.json}
[ -z "\${NO_HTML:-}" ] || rm graphify-out/graph.html
`);
    run(['git', 'init', '-q']);
    run(['git', 'add', '--', '.gitignore', 'graphify', 'plugins']);
    run(['git', '-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture']);
    const all = ['updated ' + path.basename(root), 'updated demo'];
    expect(refresh()).toEqual(all);
    expect(refresh()).toEqual([]);
    write('notes.md', 'new');
    expect(refresh()).toEqual(all.slice(0, 1));
    fs.unlinkSync(path.join(root, 'notes.md'));
    write('plugins/demo/main.ts', 'edited');
    expect(refresh()).toEqual(all);
    run(['git', 'add', 'plugins/demo/main.ts']);
    expect(refresh()).toEqual(all);
    run(['git', 'restore', '--source=HEAD', '--staged', '--worktree', 'plugins/demo/main.ts']);
    expect(refresh()).toEqual(all);
    expect(refresh()).toEqual([]);
    fs.unlinkSync(path.join(root, 'plugins/demo/graphify-out/graph.json'));
    expect(refresh()).toEqual(['updated demo']);
    write('graphify-out/graph.json', 'changed');
    expect(refresh()).toEqual(all.slice(0, 1));
    expect(refresh({ GRAPHIFY_FORCE: '1', FAIL: 'demo' })).toEqual(all);
    expect(refresh()).toEqual(['updated demo']);
    expect(refresh({ VERSION: '2' })).toEqual(all);
    expect(refresh({ VERSION: '2', GRAPHIFY_FORCE: 'true' })).toEqual(all);
    expect(refresh({ VERSION: '2', GRAPHIFY_VIZ_NODE_LIMIT: '0' })).toEqual(all);
    expect(refresh()).toEqual(all);
    write('graphify-out/config/git/ignore', '*.py\n');
    expect(refresh()).toEqual(all);
    expect(refresh()).toEqual([]);
    write('plugins/demo/graphify-out/.graph.html.stale', '');
    expect(refresh()).toEqual(['updated demo']);
    expect(refresh()).toEqual(['updated demo']);
    fs.unlinkSync(path.join(root, 'plugins/demo/graphify-out/.graph.html.stale'));
    expect(refresh({ NO_HTML: '1' })).toEqual(['updated demo']);
    expect(refresh()).toEqual([]);
    write('.graphifyignore', '*.ts');
    expect(refresh({ VERSION: '2' })).toEqual(all);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
