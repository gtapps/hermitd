import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, SCRIPTS_DIR, runBash } from './helpers/run';
import { setupWorkdir, hermit, write, readJson } from './helpers/workdir';
import { mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { seedRunningRoutine, doctorPassStub, listDuplicateScopes, runInterruptedBash } from './helpers/plugin-update';

describe('static file checks', () => {
  test('hermitd-update refreshes marketplaces (core first), then moves the pin', () => {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'update-sequence.ts'), 'utf8');
    const marketplaceIdx = src.indexOf("'plugin', 'marketplace', 'update'");
    const updateLoopIdx = src.indexOf('await target.updatePlugin(row)');
    expect(marketplaceIdx).toBeGreaterThan(-1);
    expect(updateLoopIdx).toBeGreaterThan(-1);
    expect(marketplaceIdx).toBeLessThan(updateLoopIdx);
  });
});

describe('hermitd-update with Docker scaffolding and no running stack', () => {
  // PATH holds only an optional `docker` stub, so `command -v docker` sees exactly that.
  async function run(dockerStub: string | null) {
    const wd = setupWorkdir();
    const proj = wd.dir;
    try {
      fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
      write(hermit(proj, 'config.json'), '{}');
      write(path.join(proj, 'docker-compose.hermit.yml'), 'services:\n  hermit:\n    image: test\n');
      write(path.join(proj, 'Dockerfile.hermit'), 'FROM ubuntu:26.04\n');
      const bin = path.join(proj, '.path');
      fs.mkdirSync(bin);
      if (dockerStub) {
        write(path.join(bin, 'docker'), dockerStub);
        fs.chmodSync(path.join(bin, 'docker'), 0o755);
      }
      const proc = Bun.spawn({
        cmd: [Bun.which('bash')!, path.join(SCRIPTS_DIR, 'hermitd-update.sh'), '--yes'],
        cwd: proj,
        env: { HOME: proj, PATH: bin },
        stdin: Buffer.from(''), stdout: 'pipe', stderr: 'pipe',
      });
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      return { stderr, exitCode };
    } finally { wd.cleanup(); }
  }

  // Inside the container the image ships no docker CLI.
  test('without a docker CLI it points at the Docker host', async () => {
    const r = await run(null);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('host terminal where Docker runs');
    expect(r.stderr).not.toContain('container is stopped');
  });

  test('with docker but no running stack it says the container is stopped', async () => {
    const r = await run('#!/bin/sh\nexit 0\n');
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('container is stopped');
    expect(r.stderr).not.toContain('host terminal where Docker runs');
  });
});

describe('hermitd-update host path', () => {
  // Build a workdir with the wrapper installed at .hermit/bin, a config
  // (no docker compose → host path), and stub `claude`/`tmux` on a prepended PATH.
  function fixture(opts: { listJson: (proj: string) => string }) {
    const wd = setupWorkdir();
    const proj = wd.dir;
    const binDir = hermit(proj, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.copyFileSync(
      path.join(PLUGIN_ROOT, 'state-templates', 'bin', 'hermitd-update'),
      path.join(binDir, 'hermitd-update'),
    );
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'state-templates', 'bin', 'hermitd-run'), hermit(proj, 'bin', 'hermitd-run'));
    fs.chmodSync(hermit(proj, 'bin', 'hermitd-run'), 0o755);
    write(hermit(proj, 'config.json'),
      JSON.stringify({ tmux_session_name: 'hermit-{project_name}', _hermit_versions: { 'hermitd': '1.2.0' } }));

    const stub = path.join(proj, '.stub');
    fs.mkdirSync(stub, { recursive: true });
    const listFile = path.join(stub, 'list.json');
    const recFile = path.join(stub, 'rec.txt');
    const mpRecFile = path.join(stub, 'mp-rec.txt');
    write(listFile, opts.listJson(proj));
    write(path.join(stub, 'claude'),
      `#!/usr/bin/env bash\n` +
      `if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then cat "${listFile}"; exit 0; fi\n` +
      `if [ "$1" = "plugin" ] && [ "$2" = "update" ]; then echo "$@" >> "${recFile}"; exit 0; fi\n` +
      `if [ "$1" = "plugin" ] && [ "$2" = "marketplace" ] && [ "$3" = "update" ]; then echo "$4" >> "${mpRecFile}"; exit 0; fi\n` +
      `exit 0\n`);
    write(path.join(stub, 'tmux'),
      `#!/usr/bin/env bash\n[ "$1" = "has-session" ] && exit 1\nexit 0\n`);
    fs.chmodSync(path.join(stub, 'claude'), 0o755);
    fs.chmodSync(path.join(stub, 'tmux'), 0o755);

    return { wd, proj, recFile, mpRecFile, env: { HERMIT_PLUGIN_ROOT: PLUGIN_ROOT, HOME: proj, CLAUDE_CONFIG_DIR: path.join(proj, 'config'), CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(proj, 'plugins'), PATH: `${stub}:${process.env.PATH}` } };
  }

  for (const scenario of ['doctor-fails', 'doctor-no-report', 'verdict-fail', 'interrupted', 'ready', 'busy', 'timeout-evolve', 'stop-fails', 'old-watchdog', 'self-run', 'below-floor', 'bun-below-floor', 'no-cc-update']) {
    test(`live host update: ${scenario}`, async () => {
      const f = fixture({ listJson: proj => {
        const list = JSON.parse(listDuplicateScopes(proj));
        if (scenario.endsWith('below-floor')) for (const p of list) p.installPath = path.join(proj, 'cache', p.id.split('@')[0]);
        return JSON.stringify(list);
      } });
      try {
        const log = path.join(f.proj, 'live-calls');
        const bin = hermit(f.proj, 'bin');
        write(path.join(f.proj, '.stub/tmux'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$LIVE_CALLS"
if [ "$1" = display-message ]; then printf 'hermit-test\\n'; fi
exit 0
`);
        write(path.join(bin, 'hermitd-watchdog'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$LIVE_CALLS"
[ "$LIVE_SCENARIO" != old-watchdog ] || { echo unsupported; exit 1; }
if [ "$1" = await-quiet ]; then
  if [ "$LIVE_SCENARIO" = busy ]; then echo '{"status":"timeout","reason":"execution_not_idle"}'; else echo '{"status":"ready"}'; fi
  exit 0
fi
count=0
[ ! -f "$LIVE_CALLS.count" ] || read -r count < "$LIVE_CALLS.count"
count=$((count + 1)); echo "$count" > "$LIVE_CALLS.count"
if [ "$LIVE_SCENARIO" = interrupted ] && [ "$count" = 1 ]; then
  : > "$LIVE_CALLS.ready"
  exec sleep 30
fi
if [ "$LIVE_SCENARIO" = timeout-evolve ]; then
  echo '{"status":"timeout","reason":"execution_not_idle"}'
else
  echo '{"status":"ready"}'
fi
`);
        for (const name of ['stop', 'start']) {
          write(path.join(bin, `hermitd-${name}`), `#!/usr/bin/env bash\n echo "${name} $*" >> "$LIVE_CALLS"\n[ "${name}:$LIVE_SCENARIO" != stop:stop-fails ]\n`);
          fs.chmodSync(path.join(bin, `hermitd-${name}`), 0o755);
        }
        fs.chmodSync(path.join(bin, 'hermitd-watchdog'), 0o755);
        fs.renameSync(path.join(bin, 'hermitd-run'), path.join(bin, 'hermitd-run.real'));
        write(path.join(bin, 'hermitd-run'), `#!/usr/bin/env bash
${doctorPassStub}if [ "$1" = harness-request ] || [ "$1" = request-restart ]; then
  printf '%s\\n' "$*" >> "$LIVE_CALLS"
  echo '{"status":"requested","when":"quiet"}'
  exit 0
fi
exec "$(dirname "$0")/hermitd-run.real" "$@"
`);
        fs.chmodSync(path.join(bin, 'hermitd-run'), 0o755);
        write(hermit(f.proj, 'config.json'), JSON.stringify({ channels: {}, tmux_session_name: 'hermit-test', _hermit_versions: { hermitd: '0.0.1' } }));
        // Claude Code: `update` and `--version` are recorded; below-floor stays on an old install.
        const claudeStub = path.join(f.proj, '.stub/claude');
        write(claudeStub, fs.readFileSync(claudeStub, 'utf8').replace('exit 0\n', '')
          + 'if [ "$1" = "update" ]; then printf "claude update\\n" >> "$LIVE_CALLS"; fi\n'
          + `if [ "$1" = "--version" ]; then echo "${scenario === 'below-floor' ? '2.1.301' : '2.1.400'} (Claude Code)"; fi\nexit 0\n`);
        if (scenario.endsWith('below-floor')) {
          fs.mkdirSync(path.join(f.proj, 'cache/hermitd/.claude-plugin'), { recursive: true });
          write(path.join(f.proj, 'cache/hermitd/.claude-plugin/plugin.json'), JSON.stringify({ engines: { 'claude-code': '>=2.1.308' } }));
        }
        // Claude Code meets the floor; the updated core needs a Bun newer than the one running this test.
        if (scenario === 'bun-below-floor') write(path.join(f.proj, 'cache/hermitd/.claude-plugin/hermit-meta.json'), JSON.stringify({ required_bun_version: '>=99.0.0' }));
        const runUpdate = scenario === 'interrupted'
          ? (script: string, opts: NonNullable<Parameters<typeof runBash>[1]>) => runInterruptedBash(script, opts, `${log}.ready`)
          : runBash;
        const active = scenario === 'busy' || scenario === 'stop-fails';
        if (active) seedRunningRoutine(f.proj);
        const r = await runUpdate(hermit(f.proj, 'bin', 'hermitd-update'), {
          args: ['--yes', ...(scenario === 'no-cc-update' ? ['--no-cc-update'] : [])], cwd: f.proj,
          env: { ...f.env, LIVE_CALLS: log, LIVE_SCENARIO: scenario, TMUX: scenario === 'self-run' ? '/tmp/tmux-test,1,0' : '' },
        });
        if (active) expect(readJson(hermit(f.proj, 'state/routine-unfinished.json')).weekly.state).toBe(scenario === 'stop-fails' ? 'started' : 'interrupted');
        if (scenario === 'interrupted') {
          expect(r.exitCode).toBe(130);
          expect(r.stderr).toContain('Update interrupted before the restart; rerun `hermitd update` to finish.');
          expect(fs.existsSync(hermit(f.proj, 'state', 'update-in-progress.json'))).toBe(false);
          expect(fs.readFileSync(log, 'utf8')).not.toMatch(/^stop(?: |$)/m);
          return;
        }
        expect(r.exitCode).toBe(0);
        const history = readJson(hermit(f.proj, 'state/update-history.jsonl'));
        expect(history.doctor).toEqual(scenario === 'self-run' ? { status: 'skipped', reason: 'self_run' }
          : scenario.startsWith('doctor-') ? { status: 'error' } : { status: 'ran', issues: [{ id: 'watchdog', status: 'warn' }] });
        expect(r.stdout.includes('fixture doctor pass')).toBe(scenario !== 'self-run');
        expect(r.stdout.includes('fixture doctor pass --fix')).toBe(scenario !== 'self-run' && !scenario.endsWith('below-floor'));
        expect(r.stderr.includes('doctor check could not run; run `hermitd doctor`')).toBe(scenario.startsWith('doctor-'));
        const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
        // Claude Code updates first, unless opted out; nothing reloads into the running session.
        expect(calls[0]).toBe(scenario === 'no-cc-update' ? 'has-session -t =hermit-test' : 'claude update');
        expect(calls.some(l => l.startsWith('harness-request'))).toBe(false);
        expect(history.cc_update.status).toBe(scenario === 'no-cc-update' ? 'skipped' : 'unchanged');
        if (scenario === 'below-floor') {
          // The restart would load a Claude Code the new core refuses: nothing waits or restarts.
          expect(r.stderr).toContain("below hermitd's minimum 2.1.308");
          expect(r.stdout).toContain('Update blocked');
          expect(calls.some(l => /^(stop|start)/.test(l) || l.includes('await-'))).toBe(false);
          return;
        }
        if (scenario === 'bun-below-floor') {
          // The live resident keeps running: hermitd-start would refuse the updated core on this Bun.
          expect(r.stderr).toContain(`Bun ${Bun.version} is below hermitd's minimum 99.0.0`);
          expect(r.stdout).toContain("Update blocked: Bun is below hermitd's minimum");
          expect(history.restarted).toBe(false);
          expect(calls.some(l => /^(stop|start)/.test(l) || l.includes('await-') || l.startsWith('request-restart'))).toBe(false);
          return;
        }
        if (scenario === 'self-run') {
          // The resident's own turn cannot wait on itself: it asks for a restart once quiet.
          expect(calls.some(l => l.startsWith('await-'))).toBe(false);
          expect(calls).toContain('request-restart .hermit --when-quiet');
          expect(calls.some(l => l.startsWith('stop') || l.startsWith('start'))).toBe(false);
          expect(history.restart_requested).toBe(true);
          return;
        }
        const stopped = calls.findIndex(line => line.trim() === 'stop');
        const started = calls.indexOf('start --resume');
        if (scenario === 'timeout-evolve') {
          expect(stopped).toBe(-1);
          expect(started).toBe(-1);
          expect(r.stderr).toContain('rerun `hermitd update`');
          expect(calls.some(l => l.startsWith('await-quiet'))).toBe(false);
          return;
        }
        expect(stopped).toBeGreaterThan(-1);
        if (scenario === 'stop-fails') expect(started).toBe(-1);
        else expect(started).toBeGreaterThan(stopped);
        // An evolve turn still running ends first, then a short quiet wait; a busy agent restarts anyway.
        if (scenario !== 'old-watchdog') {
          expect(calls.filter(l => l.startsWith('await-'))).toEqual(['await-upgrade', 'await-quiet 120']);
          expect(calls.findIndex(l => l.startsWith('await-quiet'))).toBeLessThan(stopped);
        }
        if (scenario === 'busy') expect(r.stdout).toContain('still busy running routine weekly (execution_not_idle); restarting now');
        expect(calls.some(l => l.startsWith('send-keys') || l.startsWith('capture-pane'))).toBe(false);
        expect(fs.existsSync(hermit(f.proj, 'state/update-in-progress.json'))).toBe(false);
      } finally { f.wd.cleanup(); }
    });
  }

  test('duplicate ids keep per-scope versions and failure status in history and summary', async () => {
    const f = fixture({ listJson: listDuplicateScopes });
    try {
      const rows = JSON.parse(listDuplicateScopes(f.proj));
      rows[2].errors = ['no-matching-tag'];
      write(path.join(f.proj, '.stub', 'list.json'), JSON.stringify(rows));
      write(path.join(f.proj, '.stub', 'claude'), `#!/usr/bin/env bash
if [ "$1 $2" = "plugin list" ]; then cat "$HOST_STUB_LIST"; exit 0; fi
if [ "$1 $2" = "plugin update" ]; then
  printf '%s\\n' "$*" >> "$HOST_STUB_CALLS"
  [ "$3 $5" = "hermitd@hermitd local" ] && exit 1
fi
exit 0
`);
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-update'), {
        args: ['--yes'], cwd: f.proj,
        env: { ...f.env, HOST_STUB_LIST: path.join(f.proj, '.stub', 'list.json'), HOST_STUB_CALLS: f.recFile },
      });
      expect(r.exitCode).toBe(0);
      expect(fs.readFileSync(f.recFile, 'utf8').trim().split('\n')).toHaveLength(3);
      const entry = readJson(hermit(f.proj, 'state', 'update-history.jsonl'));
      expect(entry.plugins).toEqual([
        { id: 'hermitd@hermitd', scope: 'local', before: '1.2.0', after: '1.2.0', status: 'failed' },
        { id: 'hermitd@hermitd', scope: 'project', before: '1.2.14', after: '1.2.14', status: 'blocked', error: 'no-matching-tag' },
        { id: 'hermitd-scribe@hermitd', scope: 'project', before: '0.0.5', after: '0.0.5', status: 'unchanged' },
      ]);
      expect(r.stdout).toContain('hermitd@hermitd (scope local): v1.2.0 -> v1.2.0 (FAILED');
      expect(r.stdout).toContain('hermitd@hermitd (scope project): v1.2.14 -> v1.2.14 (blocked');
    } finally { f.wd.cleanup(); }
  });

  const listThreeScopes = (proj: string) => JSON.stringify([
    { id: 'hermitd@hermitd', scope: 'local', enabled: true, version: '1.2.0', projectPath: proj },
    { id: 'some-user@official', scope: 'user', enabled: true, version: '0.5.0', projectPath: '/elsewhere' },
    { id: 'cross@mp', scope: 'local', enabled: true, version: '9.9.9', projectPath: '/other/project' },
  ]);

  test('stale host core bootstraps once through claude', async () => {
    const f = fixture({ listJson: listThreeScopes });
    try {
      const core = path.join(f.proj, 'plugins/marketplaces/test-mp/plugins/hermitd');
      fs.mkdirSync(path.join(core, '.claude-plugin'), { recursive: true });
      fs.mkdirSync(path.join(core, 'scripts'), { recursive: true });
      write(path.join(core, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'hermitd' }));
      fs.copyFileSync(path.join(PLUGIN_ROOT, 'scripts/hermitd-exec.sh'), path.join(core, 'scripts/hermitd-exec.sh'));
      const claude = path.join(f.proj, '.stub/claude');
      write(claude, `#!/usr/bin/env bash
if [ "$1 $2" = "plugin list" ]; then
  printf '[{"id":"hermitd@test-mp","scope":"local","enabled":true,"projectPath":"%s","installPath":"%s"}]\\n' "$PWD" "$HERMIT_PLUGIN_ROOT"
  exit 0
fi
printf '%s\\n' "$*" >> "$BOOTSTRAP_LOG"
printf 'printf "bootstrapped\\n"\\n' > "$HERMIT_PLUGIN_ROOT/scripts/hermitd-update.sh"
`);
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-update'), {
        cwd: f.proj, env: { ...f.env, HERMIT_PLUGIN_ROOT: core, BOOTSTRAP_LOG: f.recFile },
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('bootstrapped');
      expect(fs.readFileSync(f.recFile, 'utf8').trim()).toBe('plugin update hermitd@test-mp --scope local');
    } finally { f.wd.cleanup(); }
  });

  test('updates project plugin with full id + scope; skips user + cross-project', async () => {
    const f = fixture({ listJson: listThreeScopes });
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-update'), { args: ['--yes'], cwd: f.proj, env: f.env });
      const rec = fs.existsSync(f.recFile) ? fs.readFileSync(f.recFile, 'utf8') : '';
      // durable update of the project-local plugin, full id + explicit scope
      expect(rec).toContain('plugin update hermitd@hermitd --scope local');
      // user-scope and cross-project entries are NOT updated
      expect(rec).not.toContain('some-user@official');
      expect(rec).not.toContain('cross@mp');
      // user-scope surfaced as a skip hint; no live tmux session message
      expect(r.stdout).toContain('some-user@official');
      expect(r.stdout).toContain('No live tmux session');
      // history entry shape
      const hist = fs.readFileSync(hermit(f.proj, 'state', 'update-history.jsonl'), 'utf8').trim();
      const entry = JSON.parse(hist);
      expect(entry.trigger).toBe('hermitd-update');
      expect(entry.mode).toBe('host-plugins');
      expect(Array.isArray(entry.plugins)).toBe(true);
      expect(entry.plugins[0].id).toBe('hermitd@hermitd');
      // marketplace refreshed before the pin move (the bug this fixes: `plugin update`
      // only moves the pin against whatever is already in the local cache)
      const mpRec = fs.existsSync(f.mpRecFile) ? fs.readFileSync(f.mpRecFile, 'utf8') : '';
      expect(mpRec).toContain('hermitd');
    } finally { f.wd.cleanup(); }
  });

  // The confirm prompt reads one line: yes proceeds, anything else aborts cleanly, and input
  // that ends before a newline fails as `read` under `set -e` did.
  for (const [input, exitCode, updated] of [['y\n', 0, true], ['n\n', 0, false], ['', 1, false]] as const) {
    test(`confirm prompt with ${JSON.stringify(input)} exits ${exitCode}`, async () => {
      const f = fixture({ listJson: listThreeScopes });
      try {
        const proc = Bun.spawn({
          cmd: ['bash', hermit(f.proj, 'bin', 'hermitd-update')], cwd: f.proj,
          env: { ...process.env, ...f.env }, stdin: Buffer.from(input), stdout: 'pipe', stderr: 'pipe',
        });
        const [stdout] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        expect(await proc.exited).toBe(exitCode);
        expect(fs.existsSync(f.recFile)).toBe(updated);
        expect(stdout.includes('[hermit] Aborted.')).toBe(input === 'n\n');
      } finally { f.wd.cleanup(); }
    });
  }

  test('--dry-run records no update calls', async () => {
    const f = fixture({ listJson: listThreeScopes });
    try {
      await runBash(hermit(f.proj, 'bin', 'hermitd-update'), { args: ['--dry-run'], cwd: f.proj, env: f.env });
      expect(fs.existsSync(f.recFile)).toBe(false);
    } finally { f.wd.cleanup(); }
  });

  test('from a link to the project it updates the plugins recorded under the real path', async () => {
    const f = fixture({ listJson: proj => listThreeScopes(fs.realpathSync(proj)) });
    const link = `${f.proj}-link`;
    fs.symlinkSync(f.proj, link);
    try {
      const r = await runBash(path.join(SCRIPTS_DIR, 'hermitd-update.sh'), { args: ['--yes'], cwd: link, env: { ...f.env, PWD: link } });
      expect(r.stdout).not.toContain('Nothing to update');
      expect(fs.readFileSync(f.recFile, 'utf8')).toContain('hermitd@hermitd --scope local');
    } finally { fs.unlinkSync(link); f.wd.cleanup(); }
  });

  test('an unreadable plugin list fails an update the caller already opened', async () => {
    const f = fixture({ listJson: () => '[]' });
    try {
      const run = (env: Record<string, string>) =>
        runBash(path.join(SCRIPTS_DIR, 'hermitd-update.sh'), { args: ['--yes'], cwd: f.proj, env: { ...f.env, ...env } });
      const id = mint(hermit(f.proj), { source: 'update', targets: [] }).attempt_id;
      const r = await run({ HERMIT_UPGRADE_ATTEMPT: id });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain('Could not read the installed plugins');
      expect(readReceipt(hermit(f.proj), id).at(-1)).toMatchObject({ event: 'failed', reason: 'plugin_list_unavailable' });
      expect(await run({ HERMIT_UPGRADE_ATTEMPT: '' })).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('Nothing to update.') });
    } finally { f.wd.cleanup(); }
  });

  // Regression: siblings (dev-hermit, hermit-scribe, ...) previously never moved past
  // core because the source list here is intentionally NOT core-first — the wrapper
  // must reorder it itself.
  const listMultiSibling = (proj: string) => JSON.stringify([
    { id: 'hermitd-scribe@hermitd', scope: 'project', enabled: true, version: '0.0.5', projectPath: proj },
    { id: 'hermitd-dev@hermitd', scope: 'project', enabled: true, version: '0.4.6', projectPath: proj },
    { id: 'hermitd@hermitd', scope: 'project', enabled: true, version: '1.2.14', projectPath: proj },
  ]);

  test('multi-sibling: every hermit updates, core first, all recorded in history', async () => {
    const f = fixture({ listJson: listMultiSibling });
    try {
      await runBash(hermit(f.proj, 'bin', 'hermitd-update'), { args: ['--yes'], cwd: f.proj, env: f.env });
      const rec = fs.existsSync(f.recFile) ? fs.readFileSync(f.recFile, 'utf8').trim().split('\n') : [];
      // every sibling gets a durable pin move with its own id and scope
      expect(rec.some(l => l === 'plugin update hermitd@hermitd --scope project --json')).toBe(true);
      expect(rec.some(l => l === 'plugin update hermitd-dev@hermitd --scope project --json')).toBe(true);
      expect(rec.some(l => l === 'plugin update hermitd-scribe@hermitd --scope project --json')).toBe(true);
      // core is updated before either sibling, regardless of source list order
      const coreIdx = rec.findIndex(l => l.includes('hermitd@hermitd'));
      const devIdx = rec.findIndex(l => l.includes('hermitd-dev@hermitd'));
      const scribeIdx = rec.findIndex(l => l.includes('hermitd-scribe@hermitd'));
      expect(coreIdx).toBeGreaterThanOrEqual(0);
      expect(coreIdx).toBeLessThan(devIdx);
      expect(coreIdx).toBeLessThan(scribeIdx);
      // history entry records all three, not just core
      const hist = fs.readFileSync(hermit(f.proj, 'state', 'update-history.jsonl'), 'utf8').trim();
      const entry = JSON.parse(hist);
      expect(entry.plugins.map((p: any) => p.id).sort()).toEqual([
        'hermitd-dev@hermitd',
        'hermitd-scribe@hermitd',
        'hermitd@hermitd',
      ]);
    } finally { f.wd.cleanup(); }
  });
});
