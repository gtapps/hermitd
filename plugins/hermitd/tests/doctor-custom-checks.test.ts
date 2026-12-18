// Builder-defined doctor checks (`doctor.checks`, scripts/lib/doctor-custom-checks.ts):
// the one-line protocol, failure handling, the pin rule and the script's environment.
// End-to-end escalation through doctor-check.ts lives in doctor-escalation.test.ts.

import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runCustomChecks } from '../scripts/lib/doctor-custom-checks';
import { pinFixtureScript } from './helpers/script-pins';
import { withDir } from './helpers/workdir';

const hermit = (dir: string) => path.join(dir, '.hermit');

/** Write an executable check script under tools/checks/ and optionally pin it. */
function script(dir: string, name: string, body: string, pin = true): string {
  const rel = path.join('tools', 'checks', name);
  fs.mkdirSync(path.join(dir, 'tools', 'checks'), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  if (pin) pinFixtureScript(dir, rel, 'check');
  return rel;
}

const run = (dir: string, checks: any[]) => runCustomChecks(hermit(dir), { doctor: { checks } });

describe('doctor custom checks: protocol', () => {
  test('each token maps to its status and detail; a bare OK reads ok', withDir(async (dir) => {
    const rows = await run(dir, [
      { id: 'a', script: script(dir, 'a.sh', 'echo "OK all good"') },
      { id: 'b', script: script(dir, 'b.sh', 'echo "WARN export 190 min old"') },
      { id: 'c', script: script(dir, 'c.sh', 'echo "FAIL replica down"') },
      { id: 'd', script: script(dir, 'd.sh', 'echo OK') },
    ]);
    expect(rows).toEqual([
      { id: 'custom:a', status: 'ok', detail: 'all good' },
      { id: 'custom:b', status: 'warn', detail: 'export 190 min old' },
      { id: 'custom:c', status: 'fail', detail: 'replica down' },
      { id: 'custom:d', status: 'ok', detail: 'ok' },
    ]);
  }));

  test('detail is clipped to 200 characters and tier is copied', withDir(async (dir) => {
    const [row] = await run(dir, [{ id: 'long', tier: 'maintainer', script: script(dir, 'long.sh', `echo "WARN ${'x'.repeat(400)}"`) }]);
    expect(row.detail.length).toBe(200);
    expect(row.tier).toBe('maintainer');
  }));

  test('bad output, a non-zero exit and a timeout each report warn with check failed', withDir(async (dir) => {
    const rows = await run(dir, [
      { id: 'bad', script: script(dir, 'bad.sh', 'echo "all fine"') },
      { id: 'lower', script: script(dir, 'lower.sh', 'echo "ok fine"') },
      { id: 'exit', script: script(dir, 'exit.sh', 'echo "OK fine"; exit 3') },
      { id: 'fail', script: script(dir, 'fail.sh', 'echo FAIL broken; exit 1') },
      { id: 'warn', script: script(dir, 'warn.sh', 'echo WARN low; exit 2') },
      { id: 'hung', timeout_s: 1, script: script(dir, 'hung.sh', 'echo FAIL broken; sleep 5') },
      { id: 'slow', timeout_s: 1, script: script(dir, 'slow.sh', 'sleep 5; echo OK') },
    ]);
    expect(rows.map(r => [r.id, r.status, r.detail])).toEqual([
      ['custom:bad', 'warn', 'check failed: bad-output'],
      ['custom:lower', 'warn', 'check failed: bad-output'],
      ['custom:exit', 'warn', 'check failed: exit:3'],
      ['custom:fail', 'fail', 'broken'],
      ['custom:warn', 'warn', 'low'],
      ['custom:hung', 'warn', 'check failed: timeout'],
      ['custom:slow', 'warn', 'check failed: timeout'],
    ]);
  }), 15_000);

  test('checks run side by side: each waits for the others to start', withDir(async (dir) => {
    // A rendezvous: run one after another, the first would wait for the rest and time out.
    const body = 'touch "ready-$DOCTOR_CHECK_ID"; while [ "$(ls ready-* | wc -l)" -lt 3 ]; do sleep 0.05; done; echo OK';
    const checks = [1, 2, 3].map(n => ({ id: `s${n}`, timeout_s: 5, script: script(dir, `s${n}.sh`, body) }));
    const rows = await run(dir, checks);
    expect(rows.map(r => r.status)).toEqual(['ok', 'ok', 'ok']);
  }), 15_000);

  test('past 10 entries, the first 10 run and one row names the rest', withDir(async (dir) => {
    const ok = script(dir, 'ok.sh', 'echo OK');
    const rows = await run(dir, Array.from({ length: 11 }, (_, i) => ({ id: `c${i}`, script: ok })));
    expect(rows).toHaveLength(11);
    expect(rows.slice(0, 10).every(r => r.id.startsWith('custom:'))).toBe(true);
    expect(rows[10]).toMatchObject({ id: 'custom-checks', status: 'warn' });
    expect(rows[10].detail).toContain('1 doctor check(s) skipped');
  }));

  test('a repeated id runs only its first entry', withDir(async (dir) => {
    const rows = await run(dir, [
      { id: 'dup', script: script(dir, 'ok.sh', 'echo OK') },
      { id: 'dup', script: script(dir, 'warn.sh', 'echo "WARN second"') },
    ]);
    expect(rows).toEqual([{ id: 'custom:dup', status: 'ok', detail: 'ok' }]);
  }));

  test('no checks configured gives no rows', withDir(async (dir) => {
    expect(await runCustomChecks(hermit(dir), {})).toEqual([]);
    expect(await runCustomChecks(hermit(dir), { doctor: {} })).toEqual([]);
  }));
});

describe('doctor custom checks: only reviewed text runs', () => {
  test('a never-saved script does not run and names save and approve, not restore', withDir(async (dir) => {
    const rel = script(dir, 'new.sh', 'touch ran; echo OK', false);
    const [row] = await run(dir, [{ id: 'new', script: rel }]);
    expect(row.status).toBe('warn');
    expect(row.detail).toContain('script-save check new');
    expect(row.detail).toContain(`script-save approve ${rel}`);
    expect(row.detail).not.toContain('restore');
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
  }));

  test('a script changed after its pin does not run', withDir(async (dir) => {
    const rel = script(dir, 'edited.sh', 'echo OK');
    fs.writeFileSync(path.join(dir, rel), '#!/bin/sh\ntouch ran\necho OK\n', { mode: 0o755 });
    const [row] = await run(dir, [{ id: 'edited', script: rel }]);
    expect(row.status).toBe('warn');
    expect(row.detail).toContain('not the reviewed text');
    expect(row.detail).toContain(`script-save restore ${rel}`);
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
  }));

  test('a missing script names the save command', withDir(async (dir) => {
    const [row] = await run(dir, [{ id: 'gone', script: 'tools/checks/gone.sh' }]);
    expect(row.status).toBe('warn');
    expect(row.detail).toContain('script-save check gone');
  }));

  test('a path outside the project is refused without running', withDir(async (dir) => {
    const [row] = await run(dir, [{ id: 'out', script: '../outside.sh' }]);
    expect(row).toMatchObject({ id: 'custom:out', status: 'warn', detail: 'check failed: outside-project' });
  }));
});

describe('doctor custom checks: environment', () => {
  test('the script sees only the built-up environment, never the session secrets', withDir(async (dir) => {
    const before = process.env.HERMIT_TEST_SECRET;
    process.env.HERMIT_TEST_SECRET = 'do-not-leak';
    try {
      const rel = script(dir, 'env.sh', 'env > env.out; echo OK');
      const [row] = await run(dir, [{ id: 'env', script: rel }]);
      expect(row.status).toBe('ok');
      const names = fs.readFileSync(path.join(dir, 'env.out'), 'utf8').split('\n').filter(Boolean).map(l => l.split('=')[0]);
      // PWD, SHLVL, _ and OLDPWD are set by the shell itself.
      const allowed = new Set(['PATH', 'HOME', 'LANG', 'HERMIT_DIR', 'DOCTOR_CHECK_ID', 'CLAUDE_CONFIG_DIR', 'HERMIT_PLUGIN_ROOT', 'PWD', 'SHLVL', '_', 'OLDPWD']);
      expect(names.filter(n => !allowed.has(n))).toEqual([]);
      const body = fs.readFileSync(path.join(dir, 'env.out'), 'utf8');
      expect(body).toContain('DOCTOR_CHECK_ID=env');
      expect(body).not.toContain('do-not-leak');
    } finally {
      if (before === undefined) delete process.env.HERMIT_TEST_SECRET; else process.env.HERMIT_TEST_SECRET = before;
    }
  }));
});
