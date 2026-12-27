import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir, hermit, write } from './helpers/workdir';
import { current, mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import {
  runUpdate, pluginOutcomes, classifyPlugins,
  UpdateExit, type UpdateTarget, type RunResult,
} from '../scripts/lib/update-sequence';

// A recording adapter: every command and adapter step lands in `calls`, in order,
// so the update order is asserted directly instead of read back from stub binaries.
// `docker` gives it the Docker adapter's shape: marker before the pins, user scope
// included, and approve/build before the restart.
interface Scenario {
  docker?: boolean;
  live?: boolean;
  selfRun?: boolean;
  /** The preflight's reason to block, or null. */
  blocked?: string | null;
  await?: object | null;
  quiet?: object;
  failUpdate?: string;
  held?: string;
  startFails?: boolean;
  approveFails?: boolean;
  behind?: boolean;
  heldApprovalDeclines?: boolean;
  ccFails?: boolean;
  badListAfter?: boolean;
  stopIn?: 'doctor' | 'install';
  stateDirFails?: boolean;
  imageBlocked?: string;
  mode?: string;
}

function recorder(proj: string, s: Scenario = {}) {
  const calls: string[] = [];
  let lists = 0;
  let heldMoved = false;
  const marker = hermit(proj, 'state', 'update-in-progress.json');
  const hasMarker = () => fs.existsSync(marker);
  const install = path.join(proj, 'cache', 'hermitd');
  const list = (version: string) => JSON.stringify([
    { id: 'hermitd-scribe@hermitd', scope: 'project', enabled: true, version: '0.0.5', projectPath: proj },
    { id: 'hermitd@hermitd', scope: 'project', enabled: true, version, projectPath: proj, installPath: install },
    { id: 'shared@other', scope: 'user', enabled: true, version: '1.0.0' },
  ]);
  const reply = (argv: string[]): RunResult => {
    const cmd = argv.join(' ');
    if (cmd === 'claude plugin list --json') {
      if (lists++ > 0 && s.badListAfter) return { code: 1, out: 'not json' };
      return { code: 0, out: list(lists === 1 || (s.held && !heldMoved) ? '1.2.0' : '1.3.0') };
    }
    if (argv[0] === 'cat') return { code: 0, out: JSON.stringify({ engines: { 'claude-code': '>=2.1.300' } }) };
    if (argv[1] === 'await-upgrade') return s.await === null ? { code: 1, out: '' } : { code: 0, out: JSON.stringify(s.await ?? { status: 'ready' }) };
    if (argv[1] === 'await-quiet') return { code: 0, out: JSON.stringify(s.quiet ?? { status: 'ready' }) };
    if (argv[1] === 'request-restart') return { code: 0, out: '{"status":"requested","when":"quiet"}' };
    if (argv[0] === 'bun') return { code: 0, out: '{"summary":"2 added"}\n' };
    return { code: 0, out: '' };
  };
  const run: UpdateTarget['run'] = async argv => {
    calls.push(argv.join(' '));
    return reply(argv);
  };
  const target: UpdateTarget = {
    trigger: 'test',
    mode: s.mode ?? 'test-mode',
    updatesPlugins: true,
    includeUserScope: !!s.docker,
    needsPlugins: !s.docker,
    markerAtStart: !!s.docker,
    run,
    printPlan() { calls.push('plan'); },
    async updateClaudeCode() {
      calls.push(`cc-update marker=${hasMarker()}`);
      if (s.ccFails) throw new UpdateExit(1, false, 'cc_failed');
    },
    async updatePlugin({ id, scope }) {
      await run(['claude', 'plugin', 'update', id, '--scope', scope, `marker=${hasMarker()}`]);
      return id === s.failUpdate ? 'failed' : id === s.held ? 'held' : 'ok';
    },
    stateDir: () => {
      if (s.stateDirFails && calls.includes('before-bounce')) throw new Error('unsafe_state_dir');
      return hermit(proj, 'state');
    },
    stampMarker() { write(marker, '{}'); },
    clearMarker() { fs.rmSync(marker, { force: true }); },
    async live(anyOk) { return s.live ?? (s.docker ? true : anyOk); },
    printNotLive() { calls.push('not-live'); },
    async selfRun() { return s.selfRun ?? false; },
    async preflight(floor, held, core) {
      calls.push(`preflight floor=${floor} held=${held} core=${path.relative(proj, core)}`);
      return s.blocked ?? null;
    },
    async bounce() {
      calls.push(`bounce marker=${hasMarker()}`);
      if (s.startFails) throw new UpdateExit(3, false, 'host_start_failed');
      return true;
    },
    async doctor(args) {
      calls.push(`doctor ${args.join(' ')} marker=${hasMarker()}`);
      write(hermit(proj, 'state', 'doctor-report.json'), JSON.stringify({ ts: new Date().toISOString(), checks: [{ id: 'runtime', status: 'ok' }] }));
      if (s.stopIn === 'doctor') throw new UpdateExit(143, true);
    },
    historyFields: async o => ({ restarted: o.restarted, await: o.awaitStatus, reason: o.awaitReason }),
    printSummary() { calls.push('summary'); },
    async installHostCli() {
      calls.push('install-cli');
      if (s.stopIn === 'install') throw new UpdateExit(143, true);
    },
  };
  if (s.docker) {
    target.beforeBounce = async coreHeld => {
      if (coreHeld) calls.push('find-set');
      calls.push('before-bounce');
      if (s.behind) throw new UpdateExit(42, false, 'host_behind');
      if (s.approveFails) throw new UpdateExit(1, false, 'approval_failed');
    };
    target.checkImage = async core => {
      calls.push(`check-image core=${path.relative(proj, core)} held-moved=${heldMoved}`);
      return s.imageBlocked ?? null;
    };
    target.updateHeld = async ({ id }) => {
      calls.push(`update-held ${id}`);
      heldMoved = true;
      return true;
    };
    target.finishHeldCore = async argv => {
      calls.push(argv.join(' '), 'approve-held');
      if (s.heldApprovalDeclines) return false;
      calls.push('build-cached');
      return true;
    };
  }
  return { target, calls };
}

async function update(s: Scenario = {}, opts: { dryRun?: boolean } = {}) {
  const wd = setupWorkdir();
  const proj = wd.dir;
  try {
    write(hermit(proj, 'config.json'), JSON.stringify({ _hermit_versions: { hermitd: '1.2.0', 'hermitd-scribe': '0.0.5' } }));
    const { target, calls } = recorder(proj, s);
    const code = await runUpdate(target, { projectDir: proj, dryRun: opts.dryRun ?? false, assumeYes: true });
    const historyFile = hermit(proj, 'state', 'update-history.jsonl');
    const rows = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const history = rows.at(-1) ?? null;
    const dir = hermit(proj);
    const attempt = current(dir);
    return {
      code, calls, history, rows: rows.length, attempt,
      events: attempt ? readReceipt(dir, attempt.attempt_id) : [],
      marker: fs.existsSync(hermit(proj, 'state', 'update-in-progress.json')),
    };
  } finally { wd.cleanup(); }
}

const idx = (calls: string[], prefix: string) => calls.findIndex(c => c.startsWith(prefix));
const awaits = (calls: string[]) => calls.filter(c => c.includes('hermitd-watchdog await-'));
const WAITS = ['.hermit/bin/hermitd-watchdog await-upgrade', '.hermit/bin/hermitd-watchdog await-quiet 120'];

describe('update sequence order (host shape)', () => {
  test('Claude Code, pins, permissions, evolve-turn wait, quiet wait, one restart, then doctor', async () => {
    const r = await update();
    expect(r.code).toBe(0);
    const c = r.calls;
    expect(idx(c, 'cc-update')).toBeLessThan(idx(c, 'claude plugin marketplace update hermitd'));
    expect(idx(c, 'claude plugin marketplace update hermitd')).toBeLessThan(idx(c, 'claude plugin update hermitd@hermitd'));
    expect(idx(c, 'claude plugin update hermitd@hermitd')).toBeLessThan(idx(c, 'claude plugin update hermitd-scribe@hermitd'));
    // The marker goes down only once a live agent takes the update.
    expect(c.find(x => x.startsWith('claude plugin update hermitd@'))).toContain('marker=false');
    expect(c.some(x => x.includes('shared@other'))).toBe(false);
    expect(idx(c, 'bun ')).toBeGreaterThan(idx(c, 'claude plugin update hermitd-scribe'));
    // No live reload: the restart loads the plugins and evolve runs at the agent's start.
    expect(c.some(x => x.includes('harness-request'))).toBe(false);
    expect(c).toContain('preflight floor=2.1.300 held=false core=cache/hermitd');
    expect(awaits(c)).toEqual(WAITS);
    // The marker comes off before the restart, so the next boot's evolve does not see it.
    expect(c.filter(x => x.startsWith('bounce'))).toEqual(['bounce marker=false']);
    expect(idx(c, '.hermit/bin/hermitd-watchdog await-quiet')).toBeLessThan(idx(c, 'bounce'));
    expect(c.filter(x => x.startsWith('doctor'))).toEqual(['doctor doctor --fix marker=false']);
    expect(idx(c, 'bounce')).toBeLessThan(idx(c, 'doctor'));
    expect(c.slice(-2)).toEqual(['summary', 'install-cli']);
    expect(r.marker).toBe(false);
    expect(r.history).toMatchObject({ trigger: 'test', mode: 'test-mode', restarted: true, doctor: { status: 'ran', issues: [] } });
    expect(r.history.attempt_id).toBe(r.attempt?.attempt_id);
    expect(r.events.filter(row => row.event === 'stage').map(row => row.stage)).toEqual(['confirmed', 'pins_moved', 'restarted']);
    expect(r.attempt?.installed).toMatchObject({ hermitd: '1.3.0' });
    expect(r.history.reload_plugins_sent).toBeUndefined();
  });

  test('a busy agent past the quiet wait still restarts', async () => {
    const r = await update({ quiet: { status: 'timeout', reason: 'execution_not_idle' } });
    expect(r.calls.filter(x => x.startsWith('bounce'))).toHaveLength(1);
    expect(r.history).toMatchObject({ restarted: true, await: 'ready' });
  });

  test('a failed core pin still restarts on what moved', async () => {
    const r = await update({ failUpdate: 'hermitd@hermitd' });
    expect(r.history.plugins[0]).toMatchObject({ id: 'hermitd@hermitd', status: 'failed' });
    expect(r.calls.filter(x => x.startsWith('bounce'))).toHaveLength(1);
  });

  test('self-run asks for a quiet restart, never waits, bounces or runs doctor', async () => {
    const r = await update({ selfRun: true });
    expect(awaits(r.calls)).toEqual([]);
    expect(r.calls).toContain('.hermit/bin/hermitd-run request-restart .hermit --when-quiet');
    expect(r.calls.some(x => x.startsWith('bounce') || x.startsWith('doctor') || x.includes('harness-request'))).toBe(false);
    expect(r.history.doctor).toEqual({ status: 'skipped', reason: 'self_run' });
    expect(r.history.restart_requested).toBe(true);
    expect(r.marker).toBe(false);
  });

  test('self-run clears a marker an earlier run left', async () => {
    const wd = setupWorkdir();
    try {
      write(hermit(wd.dir, 'config.json'), '{}');
      write(hermit(wd.dir, 'state', 'update-in-progress.json'), '{"at":"stale"}');
      const { target } = recorder(wd.dir, { selfRun: true });
      expect(await runUpdate(target, { projectDir: wd.dir, dryRun: false, assumeYes: true })).toBe(0);
      expect(fs.existsSync(hermit(wd.dir, 'state', 'update-in-progress.json'))).toBe(false);
    } finally { wd.cleanup(); }
  });

  test('a restamp that fails around a wait does not stop the update; a failed first stamp does', async () => {
    for (const [failFrom, code, bounced] of [[2, 0, true], [1, 1, false]] as const) {
      const wd = setupWorkdir();
      try {
        write(hermit(wd.dir, 'config.json'), JSON.stringify({ _hermit_versions: { hermitd: '1.2.0' } }));
        const { target, calls } = recorder(wd.dir);
        let stamps = 0;
        const stamp = target.stampMarker.bind(target);
        target.stampMarker = () => { if (++stamps >= failFrom) throw new Error('unsafe_state_dir'); stamp(); };
        expect(await runUpdate(target, { projectDir: wd.dir, dryRun: false, assumeYes: true })).toBe(code);
        expect(calls.some(x => x.startsWith('bounce'))).toBe(bounced);
      } finally { wd.cleanup(); }
    }
  });

  test('a declined held-core approval restarts on the first image', async () => {
    const r = await update({ docker: true, held: 'hermitd@hermitd', heldApprovalDeclines: true });
    expect(r.calls.filter(x => x === 'approve-held')).toHaveLength(1);
    expect(r.calls).not.toContain('build-cached');
    expect(r.calls.filter(x => x.startsWith('bounce'))).toHaveLength(1);
    expect(r.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'approval_required' }));
    expect(r.events).toContainEqual(expect.objectContaining({ event: 'deploy_pending', reason: 'approval_required' }));
  });

  test('a blocking preflight: nothing waits or restarts, doctor without --fix, reason in history', async () => {
    const r = await update({ blocked: 'cc_below_floor' });
    expect(r.calls.some(x => x.includes('hermitd-watchdog') || x.startsWith('bounce'))).toBe(false);
    expect(r.calls.filter(x => x.startsWith('doctor'))).toEqual(['doctor doctor marker=false']);
    expect(r.history).toMatchObject({ restarted: false, await: 'blocked', reason: 'cc_below_floor' });
    expect(r.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'claude_code_below_floor' }));
  });

  test('a Bun below the updated core\'s minimum blocks with its own reason', async () => {
    const r = await update({ blocked: 'bun_below_floor' });
    expect(r.calls.some(x => x.includes('hermitd-watchdog') || x.startsWith('bounce'))).toBe(false);
    expect(r.history).toMatchObject({ restarted: false, await: 'blocked', reason: 'bun_below_floor' });
    expect(r.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'bun_below_floor' }));
    // From the resident's own session, no deferred restart is requested either.
    const self = await update({ blocked: 'bun_below_floor', selfRun: true });
    expect(self.calls.some(x => x.includes('request-restart'))).toBe(false);
  });

  test('an evolve turn that does not end skips the restart but still runs doctor and writes history', async () => {
    const r = await update({ await: { status: 'timeout', reason: 'execution_not_idle' } });
    expect(r.calls.some(x => x.startsWith('bounce') || x.includes('await-quiet'))).toBe(false);
    expect(r.calls.some(x => x.startsWith('doctor'))).toBe(true);
    expect(r.history).toMatchObject({ restarted: false, await: 'timeout' });
    expect(r.marker).toBe(false);
  });

  test('an unreadable wait answer proceeds to the restart', async () => {
    const r = await update({ await: null });
    expect(r.calls.filter(x => x.startsWith('bounce'))).toHaveLength(1);
  });

  test('a failed start ends the update with its code, removes the marker and records the stop', async () => {
    const r = await update({ startFails: true });
    expect(r.code).toBe(3);
    expect(r.marker).toBe(false);
    expect(r.rows).toBe(1);
    expect(r.history).toEqual({
      doctor: { status: 'skipped', reason: 'stopped' }, ts: expect.any(String), trigger: 'test', mode: 'test-mode',
      attempt_id: expect.any(String),
      plugins: [
        { id: 'hermitd@hermitd', scope: 'project', before: '1.2.0', after: '1.3.0', status: 'updated' },
        { id: 'hermitd-scribe@hermitd', scope: 'project', before: '0.0.5', after: '0.0.5', status: 'unchanged' },
      ],
      pins_verified: true, restarted: false, await: { status: 'stopped', reason: 'host_start_failed' },
    });
  });

  test('a stop before any plugin update writes no row', async () => {
    const r = await update({ ccFails: true });
    expect(r.code).toBe(1);
    expect(r.rows).toBe(0);
  });

  test('a signal during doctor after the restart records that the restart happened', async () => {
    const r = await update({ stopIn: 'doctor' });
    expect(r.code).toBe(143);
    expect(r.rows).toBe(1);
    expect(r.history).toMatchObject({ restarted: true, await: { status: 'stopped', reason: 'interrupted' } });
  });

  test('a signal after the row was written adds no second row', async () => {
    const r = await update({ stopIn: 'install' });
    expect(r.code).toBe(143);
    expect(r.rows).toBe(1);
    expect(r.history).toMatchObject({ restarted: true, doctor: { status: 'ran' } });
  });

  test('an unreadable plugin list after the update leaves the pins unverified', async () => {
    const r = await update({ startFails: true, badListAfter: true });
    expect(r.history).toMatchObject({ pins_verified: false, await: { status: 'stopped', reason: 'host_start_failed' } });
  });

  test('no live agent: Claude Code and pins move, nothing restarts, doctor still runs', async () => {
    const r = await update({ live: false });
    expect(r.calls).toContain('not-live');
    expect(r.calls).toContain('cc-update marker=false');
    expect(r.calls.some(x => x.startsWith('bounce') || x.startsWith('preflight'))).toBe(false);
    expect(r.calls.some(x => x.startsWith('doctor'))).toBe(true);
  });

  test('--dry-run prints the plan and changes nothing', async () => {
    const r = await update({}, { dryRun: true });
    expect(r.calls).toEqual(['claude plugin list --json', 'plan']);
    expect(r.history).toBeNull();
  });

  for (const docker of [false, true]) {
    test(`--dry-run fails without a plan when the ${docker ? 'Docker' : 'host'} plugin list cannot be read`, async () => {
      const wd = setupWorkdir();
      try {
        write(hermit(wd.dir, 'config.json'), '{}');
        const { target, calls } = recorder(wd.dir, { docker });
        const dryRun = (reply: { code: number; out: string }) =>
          runUpdate({ ...target, run: () => Promise.resolve(reply) }, { projectDir: wd.dir, dryRun: true, assumeYes: true });
        expect(await dryRun({ code: 1, out: '' })).toBe(1);
        expect(calls).toEqual([]);
        // No plugins is an answer.
        expect(await dryRun({ code: 0, out: '[]' })).toBe(0);
        expect(calls).toEqual(['plan']);
      } finally { wd.cleanup(); }
    });
  }
});

describe('update sequence order (Docker shape)', () => {
  test.serial('a full update whose caller saw plugins stops before the rebuild when the list comes back empty', async () => {
    const wd = setupWorkdir();
    const before = process.env.HERMIT_UPGRADE_ATTEMPT;
    try {
      write(hermit(wd.dir, 'config.json'), '{}');
      const { target, calls } = recorder(wd.dir, { docker: true });
      const run = target.run;
      const empty = { ...target, run: (argv: string[], opts?: any) => argv.join(' ') === 'claude plugin list --json' ? Promise.resolve({ code: 1, out: '' }) : run(argv, opts) };
      const { attempt_id } = mint(hermit(wd.dir), { source: 'update', targets: [{ plugin: 'hermitd', from: '1', to: '1' }] });
      process.env.HERMIT_UPGRADE_ATTEMPT = attempt_id;
      expect(await runUpdate(empty, { projectDir: wd.dir, dryRun: false, assumeYes: true })).toBe(1);
      expect(calls.some(call => /bounce|build|approve/.test(call))).toBe(false);
      expect(readReceipt(hermit(wd.dir), attempt_id).at(-1)).toMatchObject({ event: 'failed', reason: 'plugin_list_unavailable' });
    } finally {
      if (before === undefined) delete process.env.HERMIT_UPGRADE_ATTEMPT; else process.env.HERMIT_UPGRADE_ATTEMPT = before;
      wd.cleanup();
    }
  });

  test('marker before pins, then wait for evolve, refresh entrypoint, approve, and restart', async () => {
    const r = await update({ docker: true });
    const c = r.calls;
    expect(c.find(x => x.startsWith('claude plugin update hermitd@'))).toContain('marker=true');
    expect(c.some(x => x.startsWith('claude plugin update shared@other'))).toBe(true);
    expect(awaits(c)).toEqual(WAITS);
    const pass = c.findIndex(x => x.includes('upgrade-run.ts') && x.endsWith('--context pre-build'));
    expect(idx(c, '.hermit/bin/hermitd-watchdog await-upgrade')).toBeLessThan(pass);
    expect(pass).toBeLessThan(idx(c, 'before-bounce'));
    expect(idx(c, 'before-bounce')).toBeLessThan(idx(c, '.hermit/bin/hermitd-watchdog await-quiet'));
    expect(c.filter(x => x.startsWith('bounce'))).toEqual(['bounce marker=false']);
    expect(r.marker).toBe(false);
  });

  test('a held plugin moves its pin on the rebuilt image before the restart', async () => {
    const r = await update({ docker: true, held: 'hermitd@hermitd' });
    const c = r.calls;
    expect(c).toContain('preflight floor=2.1.300 held=true core=cache/hermitd');
    expect(idx(c, 'before-bounce')).toBeLessThan(idx(c, 'update-held hermitd@hermitd'));
    expect(idx(c, 'find-set')).toBeLessThan(idx(c, 'before-bounce'));
    const pass = c.findIndex(x => x.endsWith('--context pre-build'));
    expect(idx(c, 'update-held hermitd@hermitd')).toBeLessThan(pass);
    expect(pass).toBeLessThan(idx(c, 'approve-held'));
    expect(idx(c, 'approve-held')).toBeLessThan(idx(c, 'build-cached'));
    expect(idx(c, 'build-cached')).toBeLessThan(idx(c, 'bounce'));
    expect(c.filter(x => x.startsWith('bounce'))).toHaveLength(1);
  });

  test('a blocking preflight stops before approve, build and restart', async () => {
    const r = await update({ docker: true, blocked: 'rebuild_required' });
    expect(r.calls.some(x => x === 'before-bounce' || x.startsWith('bounce') || x.includes('hermitd-watchdog'))).toBe(false);
    expect(r.calls.filter(x => x.startsWith('doctor'))).toEqual(['doctor doctor marker=false']);
    expect(r.history).toMatchObject({ await: 'blocked', reason: 'rebuild_required' });
  });

  test('the image check runs on the final image, after the build and the held core, before the waits and restart', async () => {
    const plain = await update({ docker: true });
    expect(idx(plain.calls, 'before-bounce')).toBeLessThan(idx(plain.calls, 'check-image core=cache/hermitd'));
    expect(idx(plain.calls, 'check-image')).toBeLessThan(idx(plain.calls, '.hermit/bin/hermitd-watchdog await-quiet'));
    const held = await update({ docker: true, held: 'hermitd@hermitd' });
    const c = held.calls;
    expect(c).toContain('check-image core=cache/hermitd held-moved=true');
    expect(idx(c, 'build-cached')).toBeLessThan(idx(c, 'check-image'));
    expect(idx(c, 'check-image')).toBeLessThan(idx(c, '.hermit/bin/hermitd-watchdog await-upgrade'));
  });

  test('an image below the updated core\'s Bun minimum blocks after the build, with no restart', async () => {
    const r = await update({ docker: true, imageBlocked: 'bun_below_floor' });
    expect(r.calls).toContain('before-bounce');
    expect(r.calls.some(x => x.startsWith('bounce') || x.includes('await-quiet'))).toBe(false);
    expect(r.calls.filter(x => x.startsWith('doctor'))).toEqual(['doctor doctor marker=false']);
    expect(r.marker).toBe(false);
    expect(r.history).toMatchObject({ restarted: false, await: 'blocked', reason: 'bun_below_floor' });
    expect(r.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'bun_below_floor' }));
    const probe = await update({ docker: true, imageBlocked: 'bun_probe_failed' });
    expect(probe.calls.some(x => x.startsWith('bounce'))).toBe(false);
    expect(probe.history).toMatchObject({ await: 'blocked', reason: 'bun_probe_failed' });
    expect(probe.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'plan_error', detail: 'bun_probe_failed' }));
  });

  test('a Claude Code-only rebuild must still satisfy the startup core', async () => {
    const r = await update({ docker: true, mode: 'cc-only', imageBlocked: 'bun_below_floor' });
    expect(r.calls.some(x => x.startsWith('check-image'))).toBe(true);
    expect(r.calls.filter(x => x.startsWith('bounce'))).toHaveLength(0);
  });

  test('a refused approval ends with exit 1, removes the marker and records why it stopped', async () => {
    const r = await update({ docker: true, approveFails: true });
    expect(r.code).toBe(1);
    expect(r.calls.some(x => x.startsWith('bounce'))).toBe(false);
    expect(r.marker).toBe(false);
    expect(r.rows).toBe(1);
    expect(r.history).toMatchObject({ pins_verified: true, restarted: false, await: { status: 'stopped', reason: 'approval_failed' } });
  });

  test('a history write that fails keeps the exit code and removes the marker', async () => {
    const r = await update({ docker: true, approveFails: true, stateDirFails: true });
    expect(r.code).toBe(1);
    expect(r.marker).toBe(false);
    expect(r.rows).toBe(0);
  });
});

describe('update sequence signals', () => {
  // A SIGTERM sent to the update alone (kill, timeout) lets the running command finish,
  // then ends before the restart with 143, as the shell trap did.
  test('SIGTERM waits for the running command, then exits 143 without a bounce', async () => {
    const wd = setupWorkdir();
    try {
      const proj = wd.dir;
      write(hermit(proj, 'config.json'), '{}');
      const script = path.join(proj, 'run.ts');
      write(script, `
import fs from 'node:fs';
import { runUpdate, spawnCommand } from ${JSON.stringify(path.resolve(import.meta.dir, '../scripts/lib/update-sequence.ts'))};
const proj = ${JSON.stringify(proj)};
const list = JSON.stringify([{ id: 'hermitd@m', scope: 'local', enabled: true, version: '1', projectPath: proj }]);
const target = {
  trigger: 't', mode: 'm', updatesPlugins: true, includeUserScope: false, needsPlugins: true, markerAtStart: false,
  run: (argv) => argv[1] === 'await-upgrade'
    ? spawnCommand(['sh', '-c', 'touch "$0/ready"; while [ ! -f "$0/go" ]; do sleep 0.05; done; touch "$0/done"; echo "{\\\\"status\\\\":\\\\"ready\\\\"}"', proj], proj)
    : Promise.resolve({ code: 0, out: argv.join(' ') === 'claude plugin list --json' ? list : '{"status":"ok"}' }),
  printPlan() {}, updatePlugin: async () => 'ok', stateDir: () => proj + '/.hermit/state',
  stampMarker() { fs.mkdirSync(proj + '/.hermit/state', { recursive: true }); fs.writeFileSync(proj + '/.hermit/state/update-in-progress.json', '{}'); },
  clearMarker() { fs.rmSync(proj + '/.hermit/state/update-in-progress.json', { force: true }); },
  live: async () => true, preflight: async () => null,
  bounce: async () => { fs.writeFileSync(proj + '/bounced', ''); return true; },
  doctor: async () => {}, historyFields: async () => ({}), printSummary() {}, installHostCli: async () => {},
};
process.exit(await runUpdate(target, { projectDir: proj, dryRun: false, assumeYes: true, handleSignals: true }));
`);
      const proc = Bun.spawn({ cmd: [process.execPath, script], cwd: proj, env: process.env, stdout: 'pipe', stderr: 'pipe' });
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(path.join(proj, 'ready')) && Date.now() < deadline) await Bun.sleep(20);
      expect(fs.existsSync(path.join(proj, 'ready'))).toBe(true);
      proc.kill('SIGTERM');
      // The parent has the signal; let the command finish only now.
      await Bun.sleep(100);
      write(path.join(proj, 'go'), '');
      const stderr = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(143);
      expect(fs.existsSync(path.join(proj, 'done'))).toBe(true);
      expect(fs.existsSync(path.join(proj, 'bounced'))).toBe(false);
      expect(fs.existsSync(hermit(proj, 'state', 'update-in-progress.json'))).toBe(false);
      expect(stderr).toContain('Update interrupted before the restart');
    } finally { wd.cleanup(); }
  });
});

describe('update sequence helpers', () => {
  test('outcomes key by id and scope', () => {
    const before = [{ id: 'a@m', scope: 'local', version: '1' }, { id: 'a@m', scope: 'project', version: '1' }];
    const after = [{ id: 'a@m', scope: 'local', version: '2' }, { id: 'a@m', scope: 'project', version: '1' }];
    expect(pluginOutcomes(before, after, new Set(), new Map([['a@m\tproject', 'no-matching-tag']])).map(p => p.status)).toEqual(['updated', 'blocked']);
  });

  test('classify keeps this project and user scope, core first; user scope is skipped unless included', () => {
    const list = [
      { id: 'x@m', scope: 'project', enabled: true, projectPath: '/p' },
      { id: 'hermitd@m', scope: 'local', enabled: true, projectPath: '/p' },
      { id: 'y@m', scope: 'local', enabled: true, projectPath: '/q' },
      { id: 'u@m', scope: 'user', enabled: true },
      { id: 'off@m', scope: 'project', enabled: false, projectPath: '/p' },
      // Neither kind can be updated, so neither is planned or listed as skipped.
      { id: 'cc-plugin-verbs@builtin', scope: 'user', enabled: true },
      { id: 'cc-plugin-verbs@builtin', scope: 'project', enabled: true, projectPath: '/p' },
      { id: 'mine@skills-dir', scope: 'user', enabled: true },
    ];
    const host = classifyPlugins(list, '/p');
    expect(host.update.map(r => r.id)).toEqual(['hermitd@m', 'x@m']);
    expect(host.skipped.map(r => r.id)).toEqual(['u@m']);
    expect(classifyPlugins(list, '/p', true).update.map(r => r.id)).toEqual(['hermitd@m', 'x@m', 'u@m']);
  });
});

test('renderer skew stops the update without requesting approval', async () => {
  const r = await update({ docker: true, behind: true });
  expect(r.code).toBe(42);
  expect(r.calls.some(x => x.startsWith('bounce'))).toBe(false);
  expect(r.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'host_behind' }));
  expect(r.history).toMatchObject({ restarted: false, await: { reason: 'host_behind' } });
});
