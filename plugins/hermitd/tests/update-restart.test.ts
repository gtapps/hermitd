import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir, withDir, writeConfig } from './helpers/workdir';
import { SCRIPTS_DIR } from './helpers/run';
import { upgradeStalled } from '../scripts/doctor-check';
import { evolveTurnRunning, readExecution, turnEnded, turnStarted } from '../scripts/lib/turn-state';
import { current, readReceipt } from '../scripts/lib/upgrade-attempt';

describe('doctor stalled upgrade', () => {
  const now = Date.parse('2026-12-05T14:40:00Z');
  const entry = { claimed_at: '2026-12-05T14:01:28Z', claimer_version: '1.4.46', expect_version: '1.4.49' };
  test('an old claim by an older core copy is stalled', () => {
    expect(upgradeStalled(entry, now)).toBe(true);
  });
  test('a recent claim, or one the expected copy holds, is not', () => {
    expect(upgradeStalled({ ...entry, claimed_at: '2026-12-05T14:35:00Z' }, now)).toBe(false);
    expect(upgradeStalled({ ...entry, claimer_version: '1.4.49' }, now)).toBe(false);
    expect(upgradeStalled({ expect_version: '1.4.49' }, now)).toBe(false);
  });
});

describe('held upgrade turn', () => {
  // Claude Code can keep listing an evolve runner as running after it handed back.
  const runner = [{ type: 'subagent', status: 'running', agent_type: 'hermitd:evolve-runner' }];
  test('a Stop with the runner listed holds the mark, for a bounded time', () => {
    for (const [endedAgo, held] of [[60 * 1000, true], [11 * 60 * 1000, false]] as const) {
      const wd = setupWorkdir();
      try {
        const dir = path.join(wd.dir, '.hermit');
        turnStarted(dir, 's', 'upgrade');
        turnEnded(dir, { cause: 'stop', session: 's', backgroundTasks: runner, at: Date.now() - endedAgo });
        const execution = readExecution(dir);
        expect(evolveTurnRunning(execution)).toBe(held);
        expect(execution.state).toBe(held ? 'in_flight' : 'idle');
      } finally { wd.cleanup(); }
    }
  });
});

test('Docker offline one-off failure records stderr or the exit code in the receipt', withDir(async cwd => {
  writeConfig(cwd, {});
  const bin = path.join(cwd, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'bun'));
  // Stub the shell bounce steps and Docker while keeping the one-off subprocess pipeline.
  fs.writeFileSync(path.join(bin, 'bash'), '#!/bin/sh\ncase "$2 $3" in "update-step bounce-down"|"update-step bounce-up") exit 0;; esac\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'docker'), [
    '#!/bin/sh',
    'case " $* " in *" run "*" --context offline "*) ;; *) exit 1 ;; esac',
    '[ "$OFFLINE_STDERR" = "" ] || echo "$OFFLINE_STDERR" >&2',
    'exit 7',
  ].join('\n'), { mode: 0o755 });
  const script = path.join(cwd, 'offline.ts');
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { dockerTarget } from ${JSON.stringify(path.join(SCRIPTS_DIR, 'lib/update-target-docker.ts'))};
import { runUpdate } from ${JSON.stringify(path.join(SCRIPTS_DIR, 'lib/update-sequence.ts'))};
const projectDir = process.cwd();
const target = dockerTarget(projectDir, { ccOnly: false, pluginsOnly: false });
const pin = { id: 'hermitd@mp', scope: 'local', enabled: true, version: '1.0.1', projectPath: projectDir, installPath: '/fixture' };
Object.assign(target, {
  run: async argv => ({
    code: 0,
    out: argv[0] === 'claude' && argv[2] === 'list' ? JSON.stringify([pin]) : '{"status":"ready"}',
  }),
  prepare: undefined,
  printPlan() {},
  updatePlugin: async () => 'ok',
  live: async () => true,
  preflight: async () => null,
  checkImage: async () => null,
  beforeBounce: undefined,
  doctor: async () => fs.writeFileSync('.hermit/state/doctor-report.json', JSON.stringify({ ts: new Date().toISOString(), checks: [] })),
  historyFields: async () => ({}),
  printSummary() {},
  installHostCli: async () => {},
});
process.exitCode = await runUpdate(target, { projectDir, assumeYes: true, dryRun: false });
`);
  for (const [stderr, detail] of [
    ['offline migration failed', 'offline migration failed\n'],
    ['', 'Offline upgrade exited with code 7'],
  ]) {
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, OFFLINE_STDERR: stderr, HERMIT_UPGRADE_ATTEMPT: undefined };
    const proc = Bun.spawn([process.execPath, script], { cwd, env, stdout: 'ignore', stderr: 'pipe' });
    const [errors, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(errors).toBe('');
    expect(code).toBe(0);
    const dir = path.join(cwd, '.hermit');
    const attempt = current(dir)!;
    expect(readReceipt(dir, attempt.attempt_id).find(event => event.event === 'failed')).toMatchObject({
      stage: 'offline', reason: 'offline_upgrade_failed', detail: { detail },
    });
  }
}));

describe('host update: Claude Code', () => {
  // A child process, so the stub `claude` on PATH is what the adapter's spawn finds. The stub
  // records the profile it ran under and answers --version from a file `update` rewrites.
  async function ccUpdate(opts: { fails?: boolean; optOut?: boolean; runtime?: object; shell?: string; holdPlugin?: boolean; bun?: string } = {}) {
    const wd = setupWorkdir();
    try {
      writeConfig(wd.dir, { tmux_session_name: 'hermit-test' });
      if (opts.runtime) fs.writeFileSync(path.join(wd.dir, '.hermit/state/runtime.json'), JSON.stringify(opts.runtime));
      const bin = path.join(wd.dir, '.stub');
      fs.mkdirSync(bin);
      const log = path.join(wd.dir, 'calls');
      const version = path.join(wd.dir, 'version');
      fs.writeFileSync(version, '2.1.336');
      fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
echo "\${CLAUDE_CONFIG_DIR:-default} $*" >> "${log}"
case "$1" in
  --version) echo "$(cat "${version}") (Claude Code)" ;;
  update) ${opts.fails ? 'exit 1' : `echo 2.1.337 > "${version}"`} ;;
  plugin) printf '%s\\n' '{"skipReason":"engine_range"}' ;;
esac
`, { mode: 0o755 });
      // The updated core declares its Bun minimum; the stub `bun` answers --version for the host.
      const core = path.join(wd.dir, 'core');
      if (opts.bun) {
        fs.mkdirSync(path.join(core, '.claude-plugin'), { recursive: true });
        fs.writeFileSync(path.join(core, '.claude-plugin/hermit-meta.json'), JSON.stringify({ required_bun_version: '>=1.5.0' }));
        fs.writeFileSync(path.join(bin, 'bun'), `#!/bin/sh\n[ "$1" = --version ] && echo ${opts.bun}\n`, { mode: 0o755 });
      }
      const script = path.join(wd.dir, 'cc.ts');
      fs.writeFileSync(script, `import { hostTarget } from ${JSON.stringify(path.resolve(import.meta.dir, '../scripts/lib/update-target-host.ts'))};
const target = hostTarget(${JSON.stringify(wd.dir)}, { ccUpdate: ${!opts.optOut} });
await target.updateClaudeCode!();
const fields = await target.historyFields({ plugins: [], anyOk: true, restarted: false, restartRequested: false, awaitStatus: 'ready', awaitReason: '' });
const blocked = await target.preflight('2.1.337', false, ${JSON.stringify(opts.bun ? core : '')});
const update = ${opts.holdPlugin ? "await target.updatePlugin({ id: 'hermitd@mp', scope: 'local', version: '1.4.51' })" : 'undefined'};
process.stdout.write('\\n' + JSON.stringify({ ...fields, blocked, update }));`);
      // Other files in the same test process set CLAUDE_CONFIG_DIR; the child gets only what the case names.
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: opts.shell, container: '' };
      const proc = Bun.spawn({ cmd: [process.execPath, script], cwd: wd.dir, env, stdout: 'pipe', stderr: 'pipe' });
      const [out, errText] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      await proc.exited;
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
      return { result: JSON.parse(out.trim().split('\n').pop()!), calls, stderr: errText };
    } finally { wd.cleanup(); }
  }

  test.each([
    ['its own', { config_dir: '/profiles/work', env_auth: false }, '/profiles/work'],
    ['the default', { env_auth: false }, 'default'],
    ['none recorded', {}, '/profiles/shell'],
  ] as const)('updates Claude Code and the plugins under the agent\'s profile, whatever the shell uses (%s)', async (_, runtime, used) => {
    const r = await ccUpdate({ runtime, shell: '/profiles/shell', holdPlugin: true });
    expect(r.calls).toEqual(expect.arrayContaining([`${used} update`, `${used} plugin update hermitd@mp --scope local --json`]));
    expect(r.calls.filter(line => !line.startsWith(`${used} `))).toEqual([]);
    expect(r.result.cc_update).toEqual({ status: 'updated', before: '2.1.336', after: '2.1.337' });
    expect(r.result.blocked).toBeNull();
  });

  test('a refused update warns and continues on what is installed', async () => {
    const r = await ccUpdate({ fails: true });
    expect(r.calls).toContain('default update');
    expect(r.stderr).toContain('`claude update` failed');
    expect(r.result.cc_update).toEqual({ status: 'failed', before: '2.1.336', after: '2.1.336' });
    // The restart would load a Claude Code below core's minimum, so the update stops there.
    expect(r.result.blocked).toBe('cc_below_floor');
  });

  test('--no-cc-update leaves Claude Code alone', async () => {
    const r = await ccUpdate({ optOut: true });
    expect(r.calls.some(line => line.endsWith(' update'))).toBe(false);
    expect(r.result.cc_update).toEqual({ status: 'skipped', before: null, after: null });
  });

  test('an out-of-range plugin update returns held using the Claude Code JSON reply', async () => {
    const r = await ccUpdate({ optOut: true, holdPlugin: true });
    expect(r.result.update).toBe('held');
    expect(r.calls).toContain('default plugin update hermitd@mp --scope local --json');
  });

  test("a host Bun below the updated core's minimum blocks the restart; a supported one passes", async () => {
    const old = await ccUpdate({ bun: '1.4.5' });
    expect(old.result.blocked).toBe('bun_below_floor');
    expect(old.stderr).toContain("Bun 1.4.5 is below hermitd's minimum 1.5.0");
    expect(old.stderr).toContain("Upgrade it the way it was installed. Then rerun `hermitd update`.");
    const supported = await ccUpdate({ bun: '1.5.0' });
    expect(supported.result.blocked).toBeNull();
  });
});

import { hostTarget } from '../scripts/lib/update-target-host';
import { seedRunningRoutine } from './helpers/plugin-update';
for (const finished of [false, true]) test(`update observes the stopped resident before offline upgrade (finished=${finished})`, withDir(async cwd => {
  writeConfig(cwd, {});
  seedRunningRoutine(cwd);
  const bin = path.join(cwd, '.hermit/bin');
  fs.mkdirSync(bin, { recursive: true });
  const store = '.hermit/state/routine-unfinished.json';
  fs.writeFileSync(path.join(bin, 'hermitd-stop'), `#!/bin/sh
grep -q '"state":"started"' ${store} || exit 1
${finished ? `echo '{}' > ${store}` : ''}
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'hermitd-start'), '#!/bin/sh\ntest -f offline-seen\n', { mode: 0o755 });
  const result = await hostTarget(cwd).bounce({
    argv: [process.execPath, '-e', `const row = JSON.parse(require("fs").readFileSync("${store}")).weekly;
      if (${finished ? 'row' : "row?.cause !== 'update'"}) process.exit(1);
      require("fs").writeFileSync("offline-seen", "");`],
    failed(detail) { throw new Error(detail); },
    inputsChanged(detail) { throw new Error(detail); },
  });
  expect(result).toBe(true);
}));
