import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true }); });
const repo = path.resolve(import.meta.dir, '../..');
const copies = ['.claude', '.agents'].map(dir => path.join(repo, dir, 'skills/pipeline-digest/scripts/digest.ts'));

type Run = [event: string, conclusion: string, status?: string];

// Runs the digest in a throwaway folder against a fake gh that serves each
// workflow's own history. A workflow mapped to null makes its query fail.
// `triggers` overrides a workflow's default push trigger.
function ciLine(script: string, workflows: Record<string, Run[] | null>, triggers: Record<string, string> = {}): string | undefined {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-digest-')); roots.push(root);
  for (const dir of ['plugins', 'bin', 'runs', '.github/workflows']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const [name, runs] of Object.entries(workflows)) {
    fs.writeFileSync(path.join(root, '.github/workflows', `${name}.yml`), `on:\n  ${triggers[name] ?? 'push'}:\n`);
    if (runs) fs.writeFileSync(path.join(root, 'runs', `${name}.yml`), JSON.stringify(runs.map(([event, conclusion, status = 'completed']) => ({ workflowName: name, event, conclusion, status }))));
  }
  fs.writeFileSync(path.join(root, 'bin/gh'), `#!/bin/sh
[ "$1 $2" = "run list" ] || exit 1
while [ $# -gt 0 ]; do [ "$1" = --workflow ] && exec cat "${root}/runs/$2"; shift; done
exit 1
`, { mode: 0o755 });
  const run = Bun.spawnSync([process.execPath, script, path.join(root, '.hermit')], { cwd: root, env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe' });
  expect(run.stderr.toString()).toBe('');
  return run.stdout.toString().split('\n').find(line => line.startsWith('CI on main:'));
}

for (const script of copies) {
  const label = path.relative(repo, script);

  test(`${label}: a rarely run workflow's failure is reported whatever else ran since`, () => {
    expect(ciLine(script, {
      busy: Array.from({ length: 100 }, (): Run => ['push', 'success']),
      rare: [['push', 'failure']],
      weekly: [['schedule', 'timed_out'], ['push', 'success']],
    })).toBe('CI on main: FAILING — rare, weekly');
  });

  test(`${label}: workflows no commit triggers are not CI`, () => {
    expect(ciLine(script, {
      ok: [['push', 'success']],
      labels: [['issues', 'failure']],
      stats: [['schedule', 'failure']],
    }, { labels: 'issues', stats: 'schedule' })).toBe('CI on main: green');
  });

  test(`${label}: only the newest completed verdict on main counts`, () => {
    expect(ciLine(script, {
      fixed: [['push', 'success'], ['push', 'failure']],
      fork: [['pull_request', 'failure'], ['push', 'success']],
    })).toBe('CI on main: green');
    expect(ciLine(script, {
      broken: [['push', '', 'in_progress'], ['push', 'cancelled'], ['push', 'skipped'], ['pull_request', 'success'], ['push', 'failure'], ['push', 'success']],
    })).toBe('CI on main: FAILING — broken');
  });

  test(`${label}: a failed gh query is unavailable, not green`, () => {
    expect(ciLine(script, { ok: [['push', 'success']], down: null })).toBe('CI on main: status unavailable (gh query failed)');
  });
}
