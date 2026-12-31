import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT, SCRIPTS_DIR, runBash } from './helpers/run';
import { setupWorkdir, freshDirFactory, hermit, write, readJson } from './helpers/workdir';
import { appliedSet, contextsName } from '../scripts/lib/approval';
import { seedRunningRoutine, doctorPassStub, listDuplicateScopes, runInterruptedBash } from './helpers/plugin-update';

const { freshDir: freshDockerHome, cleanup: cleanupDockerHomes } = freshDirFactory('hermit-docker-home-');
afterAll(cleanupDockerHomes);

const candidateId = 'sha256:' + 'a'.repeat(64);
const runtimeStub = `
if [ -n "$DOCKER_STUB_CALLS" ]; then echo "$*" >> "$DOCKER_STUB_CALLS"; fi
case "$*" in
  *"config --format json") echo '{"services":{"hermit":{"image":"approved","volumes":[{"type":"volume","target":"/home/claude/.claude","source":"config"}]}},"volumes":{"config":{"name":"persistent"}}}'; exit 0 ;;
  "image inspect --format {{.Id}} approved") echo ${candidateId}; exit 0 ;;
  "volume ls --format {{.Name}}") [ "$EMPTY_VOLUME" = yes ] || echo persistent; exit 0 ;;
  *"--entrypoint sh ${candidateId} -c bun --version"*)
    case "$UPDATE_SCENARIO" in
      *old-bun) echo 1.4.5 ;;
      *newer-bun) echo 1.6.0 ;;
      *probe-fails) exit 1 ;;
      *) echo "\${IMAGE_BUN:-1.5.0}" ;;
    esac; exit 0 ;;
  *"src=persistent,dst=/config,readonly"*) echo "\${CORE_META:-}" | grep . || echo '{"required_bun_version":">=1.5.0"}'; exit 0 ;;
  *" -f - up -d"*) cat > "$PWD/verified-overlay" ;;
esac
`;

describe('static file checks', () => {
  test('hermitd-docker update hands off to the shared update sequence', () => {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'hermitd-docker.sh'), 'utf8');
    const update = src.slice(src.indexOf('\n  update)'), src.indexOf('\n  update-step)'));
    // The running check and the boot-owner verdict come before anything moves.
    expect(update.indexOf('_require_running')).toBeLessThan(update.indexOf('_refuse_if_host_tmux_owner'));
    expect(update.indexOf('_refuse_if_host_tmux_owner')).toBeLessThan(update.indexOf('exec bun "$HOST_SCRIPTS/lib/update-sequence.ts" docker'));
  });

  test('the held-core second build uses the same version argument and cached netguard', () => {
    const src = fs.readFileSync(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), 'utf8');
    const cached = src.slice(src.indexOf('      build-cached)'), src.indexOf('      bounce-down)'));
    expect(cached).toContain('_build_netguard_cached');
    expect(cached).toContain('build --build-arg "CLAUDE_CODE_VERSION=${CC_BUILD_VERSION}"');
    expect(cached).not.toContain('--pull');
    expect(cached).not.toContain('--no-cache');
  });

  test('hermitd-docker warns when the container runs a stale baked entrypoint', () => {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'hermitd-docker.sh'), 'utf8');
    // The guard content-hashes the on-disk entrypoint against the image's baked copy.
    expect(src).toContain('_warn_if_entrypoint_stale()');
    expect(src).toContain('/home/claude/docker-entrypoint.sh');
    expect(src).toContain('sha256sum');
    // `up` invokes it after bringing the container up.
    const upIdx = src.indexOf('_dc -f - up -d "$@"');
    const upGuardIdx = src.indexOf('_warn_if_entrypoint_stale', upIdx);
    expect(upIdx).toBeGreaterThan(-1);
    expect(upGuardIdx).toBeGreaterThan(upIdx);
    // `update` warns only in --plugins-only mode (rebuild modes fix it inline).
    expect(src).toContain('[ "$PLUGINS_ONLY" = true ] && _warn_if_entrypoint_stale');
  });

  test('hermitd-docker setup-token gates on the container core version', () => {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'hermitd-docker.sh'), 'utf8');
    expect(src).toContain('_require_core_version_at_least()');
    expect(src).toContain('sort -V');
    // The gate runs before the mint dispatch, so a stale clone is caught up front.
    const gateIdx = src.indexOf('_require_core_version_at_least "1.2.30" "setup-token"');
    const mintIdx = src.indexOf('hermitd-run setup-token-mint terminal');
    expect(gateIdx).toBeGreaterThan(-1);
    expect(mintIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeLessThan(mintIdx);
  });

  test('hermitd-docker login switches a running hermit through the staged relay', () => {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'hermitd-docker.sh'), 'utf8');
    const login = src.slice(src.indexOf('\n  login)'), src.indexOf('\n  logs)'));

    // A running container already has a tmux server, so the sign-in goes through the
    // same staged path a channel-relayed renewal uses.
    const aliveIdx = login.indexOf('tmux has-session -t "$TMUX_SESSION"');
    const relayIdx = login.indexOf('setup-token-mint terminal --target login');
    expect(aliveIdx).toBeGreaterThan(-1);
    expect(relayIdx).toBeGreaterThan(aliveIdx);
    expect(login).toContain('hermitd-watchdog restart reauth');

    // Token mode no longer dead-ends: it explains the switch and continues.
    expect(login).toContain('Continuing switches it to a claude.ai sign-in');
    expect(login.slice(login.indexOf('$TOKEN_MODE'), aliveIdx)).not.toContain('exit 0');

    // The REPL path stays for a container with no session yet, and the mode is
    // written only AFTER the credential check — never before one exists.
    const replIdx = login.indexOf('Opening Claude Code REPL for login');
    const checkIdx = login.indexOf('.credentials.json not found');
    const writeIdx = login.indexOf("set auth_mode login");
    expect(replIdx).toBeGreaterThan(relayIdx);
    expect(writeIdx).toBeGreaterThan(checkIdx);
  });

  // A token hermit keeps its old sign-in on the volume, so the REPL path accepts only
  // a credential file the REPL rewrote with a usable login, never one that merely exists.
  test('hermitd-docker login REPL check needs a rewritten, usable sign-in', () => {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'hermitd-docker.sh'), 'utf8');
    const snippet = (start: string) => {
      const from = src.indexOf(`'bun -e "${start}`);
      return src.slice(from + 1, src.indexOf(`'`, from + 1));
    };
    const before = snippet('try{console.log(require');
    const after = snippet('const fs=require');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-login-check-'));
    const cred = (dir: string, token: string) =>
      fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
    const run = (name: string, seed: string | null, repl: string | null): number => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      if (seed !== null) cred(dir, seed);
      const env = { ...process.env, CLAUDE_CONFIG_DIR: dir };
      const mtime = execFileSync('sh', ['-c', before], { env, encoding: 'utf8' }).trim();
      if (repl !== null) {
        cred(dir, repl);
        const t = new Date(Date.now() + 5000);
        fs.utimesSync(path.join(dir, '.credentials.json'), t, t);
      }
      try {
        execFileSync('sh', ['-c', after, '_', mtime], { env, stdio: 'ignore' });
        return 0;
      } catch (e: any) {
        return e.status;
      }
    };
    try {
      expect(run('absent', null, null)).toBe(1);
      expect(run('stale-unchanged', 'old', null)).toBe(1);
      expect(run('rewritten-stub', 'old', '')).toBe(1);
      expect(run('rewritten-usable', 'old', 'new')).toBe(0);
      expect(run('fresh-install', null, 'new')).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('hermitd-docker running-container gate', () => {
  function fixture(mode: 'running' | 'stopped' | 'restarting' | 'failed' | 'invalid' | 'restarted' | 'healthy' | 'starting' | 'unhealthy' | 'nohealthcheck') {
    const wd = setupWorkdir();
    const proj = wd.dir;
    const binDir = hermit(proj, 'bin');
    const stateDir = hermit(proj, 'state');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    for (const name of ['hermitd-docker', 'hermitd-attach', 'hermitd-run']) {
      const dest = path.join(binDir, name);
      fs.copyFileSync(path.join(PLUGIN_ROOT, 'state-templates', 'bin', name), dest);
      fs.chmodSync(dest, 0o755);
    }

    write(hermit(proj, 'config.json'), JSON.stringify({
      tmux_session_name: 'hermit-{project_name}',
    }));
    write(path.join(stateDir, 'runtime.json'), JSON.stringify({
      runtime_mode: 'docker',
      tmux_session: `hermit-${path.basename(proj)}`,
    }));
    write(path.join(proj, 'docker-compose.hermit.yml'), 'services:\n  hermit:\n    image: test\n');
    write(path.join(proj, 'Dockerfile.hermit'), 'FROM ubuntu:26.04\n');
    write(path.join(proj, 'docker-compose.security.yml'), 'services:\n  hermit:\n    environment: []\n');

    const stubDir = path.join(proj, '.stub');
    const callsFile = path.join(stubDir, 'docker-calls.txt');
    fs.mkdirSync(stubDir, { recursive: true });
    write(path.join(stubDir, 'docker'), `#!/usr/bin/env bash
${runtimeStub}
if [[ " $* " == *" config -q "* ]] && [ "$DOCKER_STUB_MODE" = "invalid" ]; then
  printf 'services.hermit.volumes must be a list\n' >&2
  exit 42
fi
if [[ " $* " == *" ps --status running "* ]]; then
  if [ -n "\${DOCKER_STUB_RUNNING:-}" ]; then printf 'hermit\\n'; exit 0; fi
  case "$DOCKER_STUB_MODE" in
    running) printf 'hermit\n'; exit 0 ;;
    stopped|restarting) printf 'hermit-netguard\n'; exit 0 ;;
    failed)
      for i in 1 2 3 4 5 6 7; do
        printf 'probe-line-%s:%0400d\n' "$i" 0 >&2
      done
      exit 23
      ;;
  esac
fi
if [[ "$*" == *" test -f "* ]] && [ -n "\${DOCKER_STUB_NO_AUDIT:-}" ]; then exit 1; fi
if [[ "$*" == *"ps -a -q hermit"* ]] && [ -n "\${DOCKER_STUB_CID:-}" ]; then printf '%s\\n' "$DOCKER_STUB_CID"; exit 0; fi
case "$*" in
  *" build "*)
    if [ -n "\${DOCKER_STUB_BUILD_EXIT:-}" ]; then exit "$DOCKER_STUB_BUILD_EXIT"; fi ;;
  *" --wait --wait-timeout 40"*) exit "\${DOCKER_STUB_GATE_EXIT:-0}" ;;
  *" up -d") printf 'resume=%s\\n' "\${HERMIT_RESUME:-}" >> "$DOCKER_STUB_CALLS" ;;
  *"ps -a -q hermit"*)
    case "$DOCKER_STUB_MODE" in restarting|restarted|healthy|starting|unhealthy|nohealthcheck) printf 'agent-cid\\n' ;; esac ;;
  *"logs --no-color --tail 20 hermit"*) printf 'bun: command not found\\n' >&2 ;;
  "inspect --format {{if .State.Running}}{{.RestartCount}}{{else}}0{{end}} agent-cid") printf '3\\n' ;;
  "inspect --format {{.State.Status}} {{.State.ExitCode}} {{.RestartCount}} agent-cid")
    case "$DOCKER_STUB_MODE" in restarting) printf 'restarting 127 4\\n' ;; esac ;;
  *"{{.State.Health.Status}}"*" agent-cid")
    case "$DOCKER_STUB_MODE" in
      restarting) printf 'restarting 127 4 starting\\n' ;;
      restarted) printf 'running 0 4 healthy\\n' ;;
      healthy) printf 'running 0 3 healthy\\n' ;;
      starting) printf 'running 0 3 starting\\n' ;;
      unhealthy) printf 'running 0 3 unhealthy\\n' ;;
      nohealthcheck) printf 'running 0 3 none\\n' ;;
    esac ;;
  'inspect --format {{.Image}} agent-cid') printf 'sha256:agent\\n' ;;
  'run --rm --name '"hermitd-probe-"*' --pull never --network none --entrypoint sh sha256:agent -c bun --version')
    printf 'bun: not found\\n' >&2; exit 127 ;;
  'run --rm --name '"hermitd-probe-"*' --pull never --network none --entrypoint sh sha256:agent -c claude --version')
    printf '2.1.336 (Claude Code)\\n' ;;
  *"report.schema.json"*) printf '{"type":"object"}' ;;
  *" claude -p "*) printf '{"type":"result","subtype":"success","is_error":false,"result":"report"}\\n' ;;
  *"claude plugin list --json"*) printf '[{"id":"hermitd@mp","enabled":true,"scope":"user","installPath":"/installed/core"}]\\n' ;;
  *"doctor-check.ts"*) printf '{"checks":[{"id":"runtime","status":"ok","detail":"ready"}]}\\n' ;;
  *"harness-request"*) printf '{"status":"queued","id":"upgrade"}\\n' ;;
esac
exit 0
`);
    fs.chmodSync(path.join(stubDir, 'docker'), 0o755);
    fs.writeFileSync(path.join(stubDir, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    return {
      wd,
      proj,
      callsFile,
      env: {
        PATH: `${stubDir}:${process.env.PATH}`,
        HERMIT_PLUGIN_ROOT: PLUGIN_ROOT, HOME: freshDockerHome(), CLAUDE_CONFIG_DIR: path.join(proj, 'config'), CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(proj, 'plugins'),
        DOCKER_STUB_CALLS: callsFile,
        DOCKER_STUB_MODE: mode,
      },
    };
  }

  for (const mode of ['running', 'stopped'] as const) {
    for (const args of [['doctor'], ['doctor', 'evolve', '1.4.30']]) {
      test(`doctor ${args.slice(1).join(' ')} with container ${mode}`, async () => {
        const f = fixture(mode);
        try {
          const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args, cwd: f.proj, env: f.env });
          expect(r.exitCode).toBe(mode === 'stopped' && args.length > 1 ? 1 : 0);
          const calls = fs.readFileSync(f.callsFile, 'utf8');
          if (mode === 'stopped') {
            if (args.length === 1) {
              expect(JSON.parse(r.stdout).checks).toEqual([{
                id: 'container', status: 'fail', detail: 'no agent container; start it with `hermitd start`',
              }]);
            } else {
              expect(r.stderr).toContain('hermitd start');
            }
            expect(calls).not.toContain('exec -T');
          } else if (args.length === 1) {
            expect(JSON.parse(r.stdout).checks[0].status).toBe('ok');
            expect(calls).toContain('exec -T hermit bun /installed/core/scripts/doctor-check.ts .hermit');
          } else {
            expect(JSON.parse(r.stdout)).toEqual({ status: 'queued', id: 'upgrade' });
            expect(calls).toContain('harness-request /reload-plugins --then /hermitd:hermit-evolve unattended --expect-version 1.4.30 --purpose upgrade');
          }
        } finally { f.wd.cleanup(); }
      });
    }
  }

  test('doctor reports a restarting container and checks its image on the host', async () => {
    const f = fixture('restarting');
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args: ['doctor'], cwd: f.proj, env: f.env });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).checks).toEqual([
        { id: 'container', status: 'fail', detail: 'Container is restarting (exit 127, 4 restarts)\nbun: command not found' },
        { id: 'image', status: 'fail', detail: expect.stringContaining('bun --version (exit 127)'), diagnosis: 'bun --version (exit 127): bun: not found', fix: 'rebuild', installed_version: '2.1.336' },
      ]);
      expect(fs.readFileSync(f.callsFile, 'utf8')).not.toContain('exec -T');
    } finally { f.wd.cleanup(); }
  });

  test.each([['up'], ['restart'], ['restart', '--build'], ['doctor', 'rebuild'], ['update-step', 'verify-image']].map(args => ({ args })))(
    'the persisted core blocks an incompatible %s candidate before replacement', async ({ args }) => {
      const f = fixture('healthy');
      try {
        write(path.join(f.proj, 'Dockerfile.hermit'), 'ARG BUN_VERSION=1.5.0\n');
        const result = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), {
          args, cwd: f.proj, env: { ...f.env, IMAGE_BUN: '1.4.5', DOCKER_STUB_RUNNING: '1' },
        });
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain('Bun 1.4.5 is below required 1.5.0');
        expect(fs.readFileSync(f.callsFile, 'utf8')).not.toMatch(/ down| up -d/);
      } finally { f.wd.cleanup(); }
    });

  test('recovery reuses the approved set but rechecks the persisted floor before starting its image', async () => {
    const f = fixture('healthy');
    try {
      const start = (version: string, args: string[]) => runBash(hermit(f.proj, 'bin', 'hermitd-docker'), {
        args, cwd: f.proj, env: { ...f.env, IMAGE_BUN: version, CORE_META: '{"required_bun_version":">=1.6.0"}' },
      });
      const blocked = await start('1.5.0', ['up']);
      expect(blocked.stderr).toContain('The host renderer pins Bun 1.5.0');
      const set = appliedSet(f.proj, path.join(f.env.HOME, '.claude'))!;
      const calls = fs.readFileSync(f.callsFile, 'utf8');
      expect(calls.split('\n').find(line => line.endsWith(' config --format json'))).toContain(set);
      expect(calls).not.toContain(' up -d');
      expect((await start('1.6.0', ['up', '--build'])).exitCode).toBe(0);
      expect(appliedSet(f.proj, path.join(f.env.HOME, '.claude'))).toBe(set);
      expect(fs.readFileSync(path.join(f.proj, 'verified-overlay'), 'utf8')).toContain('pull_policy: never');
    } finally { f.wd.cleanup(); }
  });

  test('--no-recreate cannot restart a stopped container with a different image', async () => {
    const f = fixture('healthy');
    try {
      const result = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), {
        args: ['up', '--no-recreate'], cwd: f.proj, env: f.env,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('--no-recreate would keep a different image');
      expect(fs.readFileSync(f.callsFile, 'utf8')).not.toContain(' up -d');
    } finally { f.wd.cleanup(); }
  });

  test('unreadable persistent metadata blocks startup, empty first install pins the verified image', async () => {
    const f = fixture('healthy');
    try {
      const up = (env: Record<string, string>) => runBash(hermit(f.proj, 'bin', 'hermitd-docker'), {
        args: ['up'], cwd: f.proj, env: { ...f.env, ...env },
      });
      expect((await up({ CORE_META: '{}' })).exitCode).toBe(1);
      expect((await up({ EMPTY_VOLUME: 'yes' })).exitCode).toBe(0);
      expect(fs.readFileSync(path.join(f.proj, 'verified-overlay'), 'utf8')).toContain('image: ' + candidateId);
    } finally { f.wd.cleanup(); }
  });

  const STILL_STARTING = 'the agent has not started yet. Check progress with: hermitd status';
  const startCases = [
    ['restarting', 1, 'restarting (exit 127, 4 restarts)'],
    ['restarted', 1, 'running (exit 0, 4 restarts)'],
    ['healthy', 0, 'Container is up. To attach'],
    ['starting', 0, STILL_STARTING],
    // The healthcheck may be the operator's own: an unhealthy agent is reported, and
    // an override that disables it counts as started once the container runs.
    ['unhealthy', 0, 'its healthcheck reports unhealthy. Check its logs: hermitd docker logs'],
    ['nohealthcheck', 0, 'Container is up. To attach'],
  ] as const;

  function expectStartVerdict(r: { exitCode: number; stdout: string; stderr: string }, code: number, message: string) {
    expect(r.exitCode).toBe(code);
    if (code === 0) {
      expect(r.stdout).toContain(message);
      if (!message.startsWith('Container is up')) expect(r.stdout).not.toContain('Container is up');
    } else {
      expect(r.stderr).toContain(`${message}. Run: hermitd doctor`);
      expect(r.stdout).not.toContain('Container is up');
    }
  }

  test.each(startCases)('up checks a %s container before reporting success', async (mode, code, message) => {
    const f = fixture(mode);
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args: ['up'], cwd: f.proj, env: f.env });
      expectStartVerdict(r, code, message);
      const calls = fs.readFileSync(f.callsFile, 'utf8').split('\n');
      const baseline = calls.findIndex(line => line === 'inspect --format {{if .State.Running}}{{.RestartCount}}{{else}}0{{end}} agent-cid');
      const apply = calls.findIndex(line => line.endsWith(' up -d'));
      // Scoped to the agent's service: an operator's one-shot or failing sidecar would end a project-wide wait early.
      const gate = calls.findIndex(line => line.endsWith(' up -d --no-build --no-recreate --wait --wait-timeout 40 hermit'));
      const verdict = calls.findIndex(line => line.includes('{{.State.Health.Status}}'));
      expect(baseline).toBeGreaterThan(-1);
      expect(apply).toBeGreaterThan(baseline);
      expect(gate).toBeGreaterThan(apply);
      expect(verdict).toBeGreaterThan(gate);
    } finally { f.wd.cleanup(); }
  });

  // restart and the update bounce share the start check that `up` covers in full above.
  const bounceCases = startCases.filter(([mode]) => ['restarting', 'healthy', 'starting', 'unhealthy'].includes(mode));

  test.each(bounceCases)('restart checks a %s container before reporting success', async (mode, code, message) => {
    const f = fixture(mode);
    try {
      // restart needs a running agent before it bounces it.
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args: ['restart'], cwd: f.proj, env: { ...f.env, DOCKER_STUB_RUNNING: '1' } });
      expectStartVerdict(r, code, message);
      expect(r.stdout).not.toContain('Container restarted.');
      // No --no-build after the down, so an operator service with its own build: gets a missing image.
      const lines = fs.readFileSync(f.callsFile, 'utf8').split('\n');
      expect(lines.some(line => line.endsWith(' up -d'))).toBe(true);
      expect(lines.some(line => line.endsWith(' up -d --no-build'))).toBe(false);
    } finally { f.wd.cleanup(); }
  });

  test.each(bounceCases)('update bounce-up checks a %s container', async (mode, code, message) => {
    const f = fixture(mode);
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args: ['update-step', 'bounce-up', '', 'false'], cwd: f.proj, env: f.env });
      if (mode === 'healthy') {
        expect(r.exitCode).toBe(0);
        expect(r.stdout).not.toContain(STILL_STARTING);
      } else {
        expectStartVerdict(r, code, message);
      }
      expect(r.stdout).not.toContain('hermitd attach');
      if (code === 1 && mode === 'restarting') expect(fs.readFileSync(f.callsFile, 'utf8')).toContain('logs --tail=30 hermit');
    } finally { f.wd.cleanup(); }
  });

  test.each([
    ['healthy', '1', 0, 'Container is up. To attach'],
    ['restarting', '0', 1, 'restarting (exit 127, 4 restarts)'],
  ] as const)('the start verdict for a %s container ignores the gate exit code %s', async (mode, gateExit, code, message) => {
    const f = fixture(mode);
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args: ['up'], cwd: f.proj, env: { ...f.env, DOCKER_STUB_GATE_EXIT: gateExit } });
      expectStartVerdict(r, code, message);
    } finally { f.wd.cleanup(); }
  });

  test('a command that needs the agent points a crash-looping container to doctor', async () => {
    const f = fixture('restarting');
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args: ['agents'], cwd: f.proj, env: f.env });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain('restarting (exit 127, 4 restarts). Run: hermitd doctor');
      expect(r.stderr).not.toContain('Start it first');
    } finally { f.wd.cleanup(); }
  });

  test.each([
    ['healthy', true, '2.1.336', 'build --build-arg CLAUDE_CODE_VERSION=2.1.336 hermit', '', 0],
    ['healthy', false, '', 'build --no-cache hermit', '', 0],
    ['restarting', false, '', 'build --no-cache hermit', '', 1],
    ['healthy', false, '', 'build --no-cache hermit', '23', 23],
  ] as const)('doctor rebuild checks status %s, generated %s, version %s', async (mode, generated, version, build, buildExit, code) => {
    const f = fixture(mode);
    try {
      if (generated) write(path.join(f.proj, 'Dockerfile.hermit'), '# Generated by hermitd 0.0.1\nstale\n');
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), {
        args: ['doctor', 'rebuild', ...(version ? [version] : [])], cwd: f.proj,
        env: { ...f.env, DOCKER_STUB_BUILD_EXIT: buildExit },
      });
      expect(r.exitCode).toBe(code);
      const calls = fs.readFileSync(f.callsFile, 'utf8').trim().split('\n');
      expect(calls.filter(line => line.includes(' build ')).map(line => line.slice(line.indexOf(' build ') + 1))).toEqual([build]);
      expect(calls.some(line => line.endsWith(' down'))).toBe(false);
      // No --no-build, so an operator service with its own build: gets a missing image.
      expect(calls.some(line => line.endsWith(' up -d'))).toBe(!buildExit);
      expect(calls.includes('resume=1')).toBe(!buildExit);
      if (mode === 'restarting') expect(r.stderr).toContain('Run: hermitd doctor');
    } finally { f.wd.cleanup(); }
  });

  const auditSettings = '{"disableAllHooks":true,"permissions":{"deny":["Read(.env*)"]}}';
  const auditLine = (install: string, prompt: string, tail = '') =>
    `exec -T -e HERMIT_PLUGIN_ROOT=${install} hermit env -u HERMIT_RESIDENT -u HERMIT_MANAGED -u EVAL_HERMIT_RESIDENT claude -p ${prompt}`
    + ` --restricted --plugin-dir ${install} --add-dir ${install}/skills/hermit-audit --permission-mode dontAsk`
    + ` --tools Read,Grep,Glob,Bash --allowedTools Bash(.hermit/bin/hermitd-run hermit-audit *)`
    + ` --strict-mcp-config --no-session-persistence --settings ${auditSettings} --max-turns 40 --output-format json${tail}`;
  const runAudit = (f: ReturnType<typeof fixture>, args: string[], env: Record<string, string> = {}) => {
    const { HERMIT_PLUGIN_ROOT: _, ...rest } = f.env;
    return runBash(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), { args: ['audit', ...args, '--settings', auditSettings], cwd: f.proj, env: { ...rest, ...env } });
  };

  test('audit runs the read-only launch line in a running container from its installed core', async () => {
    const f = fixture('running');
    try {
      const r = await runAudit(f, ['--days', '7']);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).result).toBe('report');
      const calls = fs.readFileSync(f.callsFile, 'utf8');
      expect(calls).toContain('exec -T hermit test -f /installed/core/skills/hermit-audit/SKILL.md');
      expect(calls).toContain(auditLine('/installed/core', '/hermitd:hermit-audit --inline --days 7') + '\n');
      expect(calls).not.toContain('report.schema.json');
    } finally { f.wd.cleanup(); }
  });

  test('audit --json in a container adds the model, effort and schema read inside it, and honors HERMIT_PLUGIN_ROOT', async () => {
    const f = fixture('running');
    try {
      const r = await runAudit(f, ['--json', '--model', 'haiku', '--effort', 'high'], { HERMIT_PLUGIN_ROOT: '/branch/core' });
      expect(r.exitCode).toBe(0);
      const calls = fs.readFileSync(f.callsFile, 'utf8');
      expect(calls).toContain('exec -T hermit cat /branch/core/skills/hermit-audit/report.schema.json');
      expect(calls).toContain(auditLine('/branch/core', '/hermitd:hermit-audit --inline --days 14 --json',
        ' --model haiku --effort high --json-schema {"type":"object"}') + '\n');
    } finally { f.wd.cleanup(); }
  });

  test('audit refuses a stopped container and an older core in the container', async () => {
    const stopped = fixture('stopped');
    try {
      const r = await runAudit(stopped, []);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain('hermitd start');
      expect(fs.readFileSync(stopped.callsFile, 'utf8')).not.toContain('exec -T');
    } finally { stopped.wd.cleanup(); }
    const old = fixture('running');
    try {
      const r = await runAudit(old, [], { DOCKER_STUB_NO_AUDIT: '1' });
      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ error: 'core_predates_audit' });
      expect(r.stderr).toContain('hermitd update');
      expect(fs.readFileSync(old.callsFile, 'utf8')).not.toContain('claude -p');
    } finally { old.wd.cleanup(); }
  });

  test('running service reaches the configured tmux session', async () => {
    const f = fixture('running');
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), {
        args: ['attach'],
        cwd: f.proj,
        env: f.env,
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain(`[hermit] Attaching to tmux session: hermit-${path.basename(f.proj)}`);
      const calls = fs.readFileSync(f.callsFile, 'utf8');
      expect(calls).toContain('ps --status running --format {{.Service}}');
      expect(calls).toMatch(new RegExp(`exec -e HERMIT_ATTACH_ID=[0-9a-f]{16} hermit tmux -u attach -t hermit-${path.basename(f.proj)}\\n`));
    } finally {
      f.wd.cleanup();
    }
  });

  test('attach --ignore-size reaches tmux with the client flag and the attach id', async () => {
    const f = fixture('running');
    try {
      for (const [name, args] of [['hermitd-docker', ['attach', '--ignore-size']], ['hermitd-attach', ['--ignore-size']]] as const) {
        const r = await runBash(hermit(f.proj, 'bin', name), { args: [...args], cwd: f.proj, env: f.env });
        expect(r.exitCode).toBe(0);
      }
      const execs = fs.readFileSync(f.callsFile, 'utf8').split('\n').filter(line => line.includes(' exec -e HERMIT_ATTACH_ID='));
      expect(execs).toHaveLength(2);
      for (const line of execs) {
        expect(line).toMatch(new RegExp(`exec -e HERMIT_ATTACH_ID=[0-9a-f]{16} hermit tmux -u attach -t hermit-${path.basename(f.proj)} -f ignore-size$`));
      }
    } finally {
      f.wd.cleanup();
    }
  });

  test('attach refuses an unknown flag before reaching Docker', async () => {
    const f = fixture('running');
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args: ['attach', '--read-only'], cwd: f.proj, env: f.env });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain('Usage: hermitd attach [name] [--ignore-size]');
      expect(fs.existsSync(f.callsFile) ? fs.readFileSync(f.callsFile, 'utf8') : '').not.toContain('tmux -u attach');
    } finally {
      f.wd.cleanup();
    }
  });

  test('a finished attach hangs up only its own client inside the container', async () => {
    const f = fixture('running');
    const cid = 'a'.repeat(64);
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), { args: ['attach'], cwd: f.proj, env: { ...f.env, DOCKER_STUB_CID: cid } });
      expect(r.exitCode).toBe(0);
      const id = fs.readFileSync(f.callsFile, 'utf8').match(/exec -e HERMIT_ATTACH_ID=([0-9a-f]{16}) /)?.[1];
      expect(id).toBeDefined();
      const cleanup = `exec ${cid} sh -c `;
      const deadline = Date.now() + 10_000;
      let line: string | undefined;
      while (!(line = fs.readFileSync(f.callsFile, 'utf8').split('\n').find(l => l.startsWith(cleanup))) && Date.now() < deadline) await Bun.sleep(100);
      expect(line).toBeDefined();
      expect(line!.endsWith(` sh ${id}`)).toBe(true);
      expect(line).toContain('HERMIT_ATTACH_ID=$1');
    } finally {
      f.wd.cleanup();
    }
  });

  test('stopped service prints start guidance through both attach entrypoints', async () => {
    const f = fixture('stopped');
    try {
      for (const name of ['hermitd-docker', 'hermitd-attach']) {
        const r = await runBash(hermit(f.proj, 'bin', name), {
          args: name === 'hermitd-docker' ? ['attach'] : [],
          cwd: f.proj,
          env: f.env,
        });
        expect(r.exitCode).toBe(1);
        expect(r.stderr).toContain('[hermit] Container is not running. Start it first:');
        expect(r.stderr).toContain('hermitd start');
        expect(r.stderr).not.toContain('Could not query Docker Compose');
      }
    } finally {
      f.wd.cleanup();
    }
  });

  test('failed Compose probe prints a bounded underlying cause', async () => {
    const f = fixture('failed');
    try {
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), {
        args: ['attach'],
        cwd: f.proj,
        env: f.env,
      });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain('[hermit] Could not query Docker Compose for running services.');
      expect(r.stderr).not.toContain('Container is not running');
      const diagnosticLines = r.stderr.split('\n').filter(line => line.startsWith('probe-line-'));
      expect(diagnosticLines).toHaveLength(5);
      expect(diagnosticLines.every(line => line.length <= 300)).toBe(true);
      expect(r.stderr).not.toContain('probe-line-6:');
    } finally {
      f.wd.cleanup();
    }
  });

  test('hermitd-docker refuses up when compose config -q fails', async () => {
    const f = fixture('invalid');
    try {
      const backup = hermit(f.proj, 'state', 'docker-compose.hermit.yml.20260831T010203Z.bak');
      write(backup, 'services:\n  hermit:\n    image: previous\n');
      const r = await runBash(hermit(f.proj, 'bin', 'hermitd-docker'), {
        args: ['up'],
        cwd: f.proj,
        env: f.env,
      });

      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain('services.hermit.volumes must be a list');
      expect(r.stderr).toContain('docker-compose.override.yml');
      const calls = fs.readFileSync(f.callsFile, 'utf8');
      expect(calls).toContain('config -q');
      expect(calls).not.toContain('up -d');
    } finally {
      f.wd.cleanup();
    }
  });
});

describe('hermitd-docker update plugin loop', () => {
  for (const scenario of ['doctor-fails', 'doctor-no-report', 'verdict-fail', 'interrupted', 'plugins-only', 'full', 'cc-only', 'evolve-timeout', 'busy', 'old-watchdog', 'plugins-only-below-floor', 'engine-held', 'symlink-log', 'symlink-state',
    'full-old-bun', 'plugins-only-old-bun', 'plugins-only-newer-bun', 'plugins-only-probe-fails', 'plugins-only-meta-probe-fails']) {
  test(`quiet update: ${scenario}`, async () => {
    const wd = setupWorkdir();
    const dockerHome = freshDockerHome();
    const outerState = scenario.startsWith('symlink-') ? setupWorkdir() : undefined;
    const proj = wd.dir;
    try {
      fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
      for (const name of ['hermitd-docker', 'hermitd-run']) {
        const dest = hermit(proj, 'bin', name);
        fs.copyFileSync(path.join(PLUGIN_ROOT, 'state-templates', 'bin', name), dest);
        fs.chmodSync(dest, 0o755);
      }
      const runner = hermit(proj, 'bin/hermitd-run');
      write(runner, '#!/bin/sh\necho project-wrapper-ran >&2\nexit 8\n');
      write(hermit(proj, 'config.json'), JSON.stringify({ channels: {}, docker: { packages: ['poppler-utils'] }, tmux_session_name: 'hermit-test', _hermit_versions: scenario === 'evolve-timeout' || scenario === 'interrupted' || scenario === 'old-watchdog' ? { hermitd: '0.0.1', 'hermitd-scribe': '0.0.1' } : {} }));
      write(path.join(proj, 'docker-compose.hermit.yml'), 'services:\n  hermit:\n    image: test\n');
      write(path.join(proj, 'Dockerfile.hermit'), 'FROM ubuntu:26.04\n');
      if (scenario === 'full') write(path.join(proj, 'Dockerfile.hermit'), '# Generated by hermitd 0.0.1\nstale\n');
      const stub = path.join(proj, '.stub');
      fs.mkdirSync(stub);
      const callsFile = path.join(stub, 'docker-calls.txt');
      if (outerState) {
        write(path.join(outerState.dir, 'update-history.jsonl'), 'host log\n');
        write(path.join(outerState.dir, 'update-in-progress.json'), 'host marker\n');
        if (scenario === 'symlink-state') {
          fs.rmdirSync(hermit(proj, 'state'));
          fs.symlinkSync(outerState.dir, hermit(proj, 'state'));
        } else {
          for (const name of ['update-history.jsonl', 'update-in-progress.json']) {
            fs.symlinkSync(path.join(outerState.dir, name), hermit(proj, 'state', name));
          }
        }
      }
      write(path.join(stub, 'bun'), `#!/usr/bin/env bash
case "$1" in
  */hermitd-cli.ts)
    shift
    if [ "$1" = install ]; then echo OK; exit 0; fi
    set -- hermitd-cli "$@"
    ${doctorPassStub}
    exit 8 ;;
  *) exec "${process.execPath}" "$@" ;;
esac
`);
      fs.chmodSync(path.join(stub, 'bun'), 0o755);
      const list = JSON.parse(listDuplicateScopes(proj));
      // An install path the host cannot read: the updated core's metadata is read inside the container.
      if (scenario === 'plugins-only-below-floor' || scenario.includes('full') || scenario.includes('bun') || scenario.includes('probe') || scenario === 'engine-held') for (const p of list) p.installPath = `/cache/${p.id.split('@')[0]}/${p.version}`;
      write(path.join(stub, 'list.json'), JSON.stringify(list));
      write(path.join(stub, 'docker'), `#!/usr/bin/env bash
${runtimeStub}
echo "HERMIT_BROWSER=$HERMIT_BROWSER" >> "$DOCKER_STUB_CALLS"
if [[ " $* " == *" up -d "* ]]; then echo "HERMIT_RESUME=$HERMIT_RESUME" >> "$DOCKER_STUB_CALLS"; fi
if [[ " $* " == *" build "* ]]; then
  for arg in "$@"; do
    case "$arg" in
      */docker-compose.hermit.yml)
        if grep -q 'poppler-utils' "$(dirname "$arg")/Dockerfile.hermit"; then echo RENDERED_BEFORE_BUILD >> "$DOCKER_STUB_CALLS"; fi
        break ;;
    esac
  done
fi
if [[ " $* " == *" exec "* ]]; then
  cat >/dev/null
fi
case "$*" in
  *"exec -T hermit cat /cache/hermitd/"*"/.claude-plugin/hermit-meta.json"*)
    [ "$UPDATE_SCENARIO" != plugins-only-meta-probe-fails ] || exit 1
    echo '{"required_bun_version":">=1.5.0"}' ;;
  *".claude-plugin/plugin.json"*) [ "$UPDATE_SCENARIO" != plugins-only-below-floor ] || echo '{"engines":{"claude-code":">=2.1.308"}}' ;;
  *"run --rm --no-deps -T --entrypoint claude hermit --version"*) echo '2.1.301 (Claude Code)' ;;
  *"await-quiet"*)
    if [ "$UPDATE_SCENARIO" = busy ]; then echo '{"status":"timeout","reason":"execution_not_idle"}'; else echo '{"status":"ready"}'; fi ;;
  *"exec -T hermit claude plugin update hermitd@hermitd --scope project --json"*)
    [ "$UPDATE_SCENARIO" != engine-held ] || echo '{"command":"update","outcome":"ok","message":"Skipped: hermitd stays at 1.2.14.","updateOutcome":"skipped","skipReason":"engine_range"}' ;;
  *"await-upgrade"*)
    count=0
    [ ! -f "$DOCKER_STUB_CALLS.await" ] || read -r count < "$DOCKER_STUB_CALLS.await"
    count=$((count + 1)); echo "$count" > "$DOCKER_STUB_CALLS.await"
    if [ "$UPDATE_SCENARIO" = interrupted ] && [ "$count" = 1 ]; then
      : > "$DOCKER_STUB_CALLS.ready"
      exec sleep 30
    fi
    if [ "$UPDATE_SCENARIO" = old-watchdog ]; then echo 'unknown subcommand'; exit 1; fi
    if [ "$UPDATE_SCENARIO" = evolve-timeout ]; then
      echo '{"status":"timeout","reason":"worker_running"}'
    else
      echo '{"status":"ready"}'
    fi ;;
  *"npm view"*) echo '2.1.302' ;;
  *"ps --status running"*) echo hermit ;;
  *"claude plugin list --json"*) cat "$DOCKER_STUB_LIST" ;;
  *"claude --version"*) echo '2.1.301 (Claude Code)' ;;
  *"tmux capture-pane"*) printf '❯ ────────\\n' ;;
esac
exit 0
`);
      fs.chmodSync(path.join(stub, 'docker'), 0o755);
      const runUpdate = scenario === 'interrupted'
        ? (script: string, opts: NonNullable<Parameters<typeof runBash>[1]>) => runInterruptedBash(script, opts, `${callsFile}.ready`)
        : runBash;
      const active = ['busy', 'plugins-only', 'full', 'cc-only'].includes(scenario);
      if (active) seedRunningRoutine(proj);
      const r = await runUpdate(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), {
        args: ['update', ...(scenario.startsWith('plugins-only') ? ['--plugins-only'] : scenario === 'cc-only' ? ['--cc-only'] : []), '--yes'], cwd: proj,
        env: {
          PATH: `${stub}:${process.env.PATH}`, HERMIT_PLUGIN_ROOT: PLUGIN_ROOT,
          HOME: dockerHome, CLAUDE_CONFIG_DIR: path.join(proj, 'config'),
          CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(proj, 'plugins'),
          UPDATE_SCENARIO: scenario, DOCKER_STUB_CALLS: callsFile, DOCKER_STUB_LIST: path.join(stub, 'list.json'),
        },
      });
      if (active) expect(readJson(hermit(proj, 'state/routine-unfinished.json')).weekly.state).toBe('unfinished');
      expect(r.stderr).not.toContain('project-wrapper-ran');
      if (outerState) {
        expect(fs.readFileSync(path.join(outerState.dir, 'update-history.jsonl'), 'utf8')).toBe('host log\n');
        expect(fs.readFileSync(path.join(outerState.dir, 'update-in-progress.json'), 'utf8')).toBe('host marker\n');
        expect(r.exitCode).toBe(scenario === 'symlink-state' ? 1 : 0);
        return;
      }
      if (scenario === 'interrupted') {
        expect(r.exitCode).toBe(130);
        expect(r.stderr).toContain('Update interrupted before the restart; rerun `hermitd update` to finish.');
        expect(fs.existsSync(hermit(proj, 'state', 'update-in-progress.json'))).toBe(false);
        expect(fs.readFileSync(callsFile, 'utf8')).not.toContain(' down');
        return;
      }
      expect(r.exitCode).toBe(0);
      const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n');
      if (scenario === 'full') expect(calls).toContain('RENDERED_BEFORE_BUILD');
      if (scenario === 'cc-only') expect(r.stdout).toContain('hermitd setup docker-customize');
      const entry = readJson(hermit(proj, 'state', 'update-history.jsonl'));
      expect(fs.existsSync(hermit(proj, 'state', 'update-in-progress.json'))).toBe(false);
      expect(calls).toContain('HERMIT_BROWSER=1');
      const idx = (text: string) => calls.findIndex(l => l.includes(text));
      const timeout = scenario === 'evolve-timeout';
      const blocked = scenario === 'plugins-only-below-floor' || scenario.endsWith('old-bun') || scenario.endsWith('probe-fails');
      expect(r.stdout).toContain('fixture doctor pass');
      expect(r.stdout.includes('fixture doctor pass --fix')).toBe(!blocked);
      expect(entry.doctor).toEqual(scenario.startsWith('doctor-') ? { status: 'error' }
        : { status: 'ran', issues: [{ id: 'watchdog', status: 'warn' }] });
      expect(r.stderr.includes('doctor check could not run; run `hermitd doctor`')).toBe(scenario.startsWith('doctor-'));
      expect(entry.restarted).toBe(!timeout && !blocked);
      expect(entry.await.status).toBe(timeout ? 'timeout' : blocked ? 'blocked' : 'ready');
      expect(entry.image_built).toBe(!scenario.startsWith('plugins-only') && !timeout);
      expect(idx(' down') >= 0).toBe(!timeout && !blocked);
      expect(idx(' up -d') >= 0).toBe(!timeout && !blocked);
      // Nothing reloads into the running session: the restart loads the update and evolve runs at boot.
      expect(idx('harness-request')).toBe(-1);
      expect(entry.reload_plugins_sent).toBeUndefined();
      if (timeout) {
        expect(r.stderr).toContain('worker_running');
        expect(r.stderr).toContain('rerun `hermitd update`');
        expect(r.stdout).toContain('Update paused');
        expect(entry.cc_after).toBe('2.1.301');
        expect(idx('await-quiet')).toBe(-1);
      } else if (blocked) {
        expect(r.stdout).toContain('Update blocked');
        expect(idx('await-quiet')).toBe(-1);
        if (scenario === 'plugins-only-below-floor') {
          // Without a rebuild the restart keeps the image's Claude Code, which the new core refuses.
          expect(entry.await.reason).toBe('rebuild_required');
          expect(r.stderr).toContain("the image's Claude Code 2.1.301 is below hermitd's minimum 2.1.308");
          expect(idx('await-')).toBe(-1);
          expect(idx('-c bun --version')).toBe(-1);
        } else {
          // The probe runs on the approved image the restart would start, after the final build.
          const probe = idx('-c bun --version');
          if (scenario === 'plugins-only-meta-probe-fails') {
            // Without the updated core's minimum there is nothing to probe the image against.
            expect(probe).toBe(-1);
            expect(r.stderr).toContain("Could not check the updated core's Bun minimum, so the agent keeps running on its current image.");
            expect(entry.await.reason).toBe('bun_probe_failed');
            return;
          }
          const meta = calls.findIndex(l => /exec -T hermit cat \/cache\/hermitd\/[0-9.]+\/\.claude-plugin\/hermit-meta\.json/.test(l));
          expect(meta).toBeGreaterThan(-1);
          expect(probe).toBeGreaterThan(meta);
          expect(calls[probe]).toContain(candidateId);
          if (scenario === 'full-old-bun') {
            expect(probe).toBeGreaterThan(idx(' build '));
            expect(r.stderr).toContain('Bun 1.4.5 is below required 1.5.0');
            expect(r.stdout).toContain("the rebuilt image's Bun is below hermitd's minimum; raise it");
          }
          if (scenario === 'plugins-only-old-bun') {
            expect(r.stderr).toContain('Bun 1.4.5 is below required 1.5.0');
          }
          expect(entry.await.reason).toBe(scenario.endsWith('probe-fails') ? 'bun_probe_failed' : 'bun_below_floor');
          if (scenario === 'plugins-only-probe-fails') expect(r.stderr).toContain("Cannot run Bun in the candidate image");
        }
      } else {
        expect(calls).toContain('HERMIT_RESUME=1');
        // The evolve-turn wait, then the short quiet wait, both before the restart.
        if (scenario !== 'old-watchdog') {
          expect(calls.filter(l => l.includes('hermitd-watchdog await-')).map(l => l.slice(l.indexOf('await-')))).toEqual(['await-upgrade', 'await-quiet 120']);
          expect(idx('await-quiet')).toBeLessThan(idx(' down'));
        }
        if (scenario === 'engine-held' || scenario === 'cc-only') {
          expect(idx(' build ')).toBeLessThan(idx('await-upgrade'));
        } else if (!scenario.startsWith('plugins-only')) {
          expect(idx('await-upgrade')).toBeLessThan(idx(' build '));
        }
        expect(idx(' down')).toBeLessThan(idx(' up -d'));
      }
      if (scenario === 'busy') expect(r.stdout).toContain('still busy running routine weekly (execution_not_idle); restarting now');
      if (scenario === 'cc-only') {
        expect(idx('claude plugin update ')).toBe(-1);
      } else {
      expect(calls.filter(l => l.includes('claude plugin update ')).map(l => l.slice(l.indexOf('claude plugin update ')))).toEqual([
        'claude plugin update hermitd@hermitd --scope local --json',
        'claude plugin update hermitd@hermitd --scope project --json',
        'claude plugin update hermitd-scribe@hermitd --scope project --json',
      ]);
      expect(calls.filter(l => l.includes('claude plugin marketplace update '))).toHaveLength(1);
      expect(entry.plugins).toEqual([
        { id: 'hermitd@hermitd', scope: 'local', before: '1.2.0', after: '1.2.0', status: 'unchanged' },
        { id: 'hermitd@hermitd', scope: 'project', before: '1.2.14', after: '1.2.14', status: 'unchanged' },
        { id: 'hermitd-scribe@hermitd', scope: 'project', before: '0.0.5', after: '0.0.5', status: 'unchanged' },
      ]);
      }
      if (scenario === 'full' || scenario === 'plugins-only-newer-bun') {
        const probe = idx('-c bun --version');
        expect(probe).toBeGreaterThan(idx(scenario === 'full' ? ' build ' : 'claude plugin update hermitd-scribe'));
        expect(probe).toBeLessThan(idx(' down'));
      }
      if (scenario === 'full') {
        expect(r.stderr).not.toContain('Update interrupted');
        const offline = idx('--context offline');
        expect(idx(' down')).toBeLessThan(offline);
        expect(offline).toBeLessThan(idx(' up -d'));
        expect(calls[offline]).toContain('run --rm --no-deps -T --entrypoint bun hermit');
        expect(idx('claude plugin marketplace update')).toBeLessThan(idx(' build '));
      }
      expect(calls.some(l => l.includes('send-keys') || l.includes('capture-pane'))).toBe(false);
      if (scenario === 'engine-held') {
        // The container's Claude Code misses the new core's engines range, so the core stays put;
        // the rebuilt image updates it before the restart and boot runs evolve.
        expect(r.stderr).toContain('Skipped: hermitd stays at 1.2.14.');
        const held = idx('run --rm --no-deps -T --entrypoint claude hermit plugin update hermitd@hermitd --scope project');
        expect(held).toBeGreaterThan(idx(' build '));
        expect(held).toBeLessThan(idx(' down'));
        // The Bun probe runs on the image after the held core moved, before the restart.
        const probe = idx('-c bun --version');
        expect(probe).toBeGreaterThan(held);
        expect(probe).toBeLessThan(idx(' down'));
        expect(calls.filter(l => l.includes(' run --rm'))).toHaveLength(1);
      }
      if (scenario === 'old-watchdog') {
        expect(r.stderr.split('await-upgrade unavailable')).toHaveLength(2);
      }

    } finally { outerState?.cleanup(); wd.cleanup(); }
  });
  }
});

describe('hermitd-docker up host tmux guard', () => {
  // The fake tmux reports only the exact-match `=hermit-demo` target alive; the
  // fake docker records its argv so a refused boot shows no `up -d`, and reports
  // the service running so restart gets past its running check.
  async function up(runtime: object, env: Record<string, string> = {}, cmd = 'up', freshLiveness = false) {
    const wd = setupWorkdir();
    const proj = wd.dir;
    fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
    fs.mkdirSync(hermit(proj, 'state'), { recursive: true });
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'state-templates', 'bin', 'hermitd-docker'), hermit(proj, 'bin', 'hermitd-docker'));
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'state-templates', 'bin', 'hermitd-run'), hermit(proj, 'bin', 'hermitd-run'));
    fs.chmodSync(hermit(proj, 'bin', 'hermitd-run'), 0o755);
    write(hermit(proj, 'config.json'), JSON.stringify({ tmux_session_name: 'hermit-demo' }));
    write(path.join(proj, 'docker-compose.hermit.yml'), 'services: {}\n');
    write(path.join(proj, 'Dockerfile.hermit'), 'FROM ubuntu:26.04\n');
    write(hermit(proj, 'state', 'runtime.json'), JSON.stringify(runtime));
    if (freshLiveness) write(hermit(proj, 'state', 'routine-monitor-liveness.json'), '{}');
    const stub = path.join(proj, '.stub');
    const dockerLog = path.join(stub, 'docker.log');
    fs.mkdirSync(stub);
    write(path.join(stub, 'docker'), `#!/usr/bin/env bash\n${runtimeStub}
echo "$*" >> "${dockerLog}"\ncase "$*" in *" ps "*) echo hermit ;; *"up -d"*) echo "HERMIT_RESUME=\${HERMIT_RESUME:-unset}" >> "${dockerLog}" ;; esac\nexit 0\n`);
    write(path.join(stub, 'tmux'), '#!/usr/bin/env bash\n[ "$1 $2 $3" = "has-session -t =hermit-demo" ] && exit 0\nexit 1\n');
    write(path.join(stub, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
    for (const f of ['docker', 'tmux', 'sleep']) fs.chmodSync(path.join(stub, f), 0o755);
    try {
      const r = await runBash(hermit(proj, 'bin', 'hermitd-docker'), {
        args: cmd.split(' '), cwd: proj, env: { HERMIT_PLUGIN_ROOT: PLUGIN_ROOT, HOME: freshDockerHome(), CLAUDE_CONFIG_DIR: path.join(proj, 'config'), CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(proj, 'plugins'), PATH: `${stub}:${process.env.PATH}`, ...env },
      });
      const calls = fs.existsSync(dockerLog) ? fs.readFileSync(dockerLog, 'utf8') : '';
      return { ...r, booted: calls.includes('up -d'), resume: /HERMIT_RESUME=(\S+)/.exec(calls)?.[1] };
    } finally { wd.cleanup(); }
  }

  test('refuses while the recorded host tmux session is alive', async () => {
    const r = await up({ runtime_mode: 'tmux', tmux_session: 'hermit-demo' });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("host tmux session for this project's 'tmux' hermit");
    expect(r.booted).toBe(false);
  });

  // An inert container left by a boot conflict still counts as running, so
  // restart reaches the entrypoint just like up does.
  test('restart refuses too while the host tmux session is alive', async () => {
    const r = await up({ runtime_mode: 'tmux', tmux_session: 'hermit-demo' }, {}, 'restart');
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("host tmux session for this project's 'tmux' hermit");
    expect(r.booted).toBe(false);
  });

  // The same verdict the entrypoint gives: a fresh liveness file without the
  // tmux session is a live orphan, and the container would only go inert over it.
  test('refuses a live orphan whose tmux session is gone', async () => {
    const r = await up({ runtime_mode: 'tmux', tmux_session: 'hermit-dem' }, {}, 'up', true);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("a live 'tmux' instance owns this project's state dir");
    expect(r.booted).toBe(false);
  });

  // Each up() has its own workdir, stubs and Docker home, so the cases run side by side;
  // one after another they spent most of the timeout on a loaded CI runner.
  test('boots when the session is gone, the record is docker, or HERMIT_FORCE_BOOT=1', async () => {
    const runs = await Promise.all([
      up({ runtime_mode: 'tmux', tmux_session: 'hermit-dem' }),
      up({ runtime_mode: 'docker', tmux_session: 'hermit-demo' }),
      up({ runtime_mode: 'tmux', tmux_session: 'hermit-demo' }, { HERMIT_FORCE_BOOT: '1' }),
    ]);
    expect(runs.map(r => r.booted)).toEqual([true, true, true]);
  });

  test('restart resumes by default, --fresh starts clean, up stays fresh', async () => {
    const docker = { runtime_mode: 'docker', tmux_session: 'hermit-demo' };
    const runs = await Promise.all([
      up(docker, {}, 'restart'),
      up(docker, {}, 'restart --resume'),
      up(docker, {}, 'restart --fresh'),
      up(docker),
    ]);
    expect(runs.map(r => r.resume)).toEqual(['1', '1', '0', 'unset']);
  });
});

test('Docker run, pause, skills and watchdog dispatch only into a running container', async () => {
  const wd = setupWorkdir();
  try {
    const project = wd.dir;
    const bin = hermit(project, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    write(hermit(project, 'config.json'), '{}');
    write(path.join(project, 'docker-compose.hermit.yml'), 'services: {}');
    const stub = path.join(project, 'docker');
    fs.writeFileSync(stub, `#!/bin/sh
case " $* " in
  *" ps "*) [ "$RUNNING" != yes ] || echo hermit ;;
  *" exec "*) printf '%s\\n' "$*"; exit 7 ;;
esac
`, { mode: 0o755 });
    const home = freshDockerHome();
    const invoke = (args: string[], running: boolean) => runBash(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), {
      args, cwd: project, env: { HOME: home, PATH: `${project}:${process.env.PATH}`, RUNNING: running ? 'yes' : 'no' },
    });
    for (const [verb, command] of [['run', 'backup'], ['pause', 'status'], ['skills', 'status'], ['watchdog', 'run']]) {
      fs.writeFileSync(path.join(bin, `hermitd-${verb}`), '#!/bin/sh\necho project-wrapper-ran >&2\nexit 8\n', { mode: 0o755 });
      expect(await invoke([verb, command], true)).toMatchObject({
        exitCode: 7, stdout: expect.stringContaining(`exec -T hermit .hermit/bin/hermitd-${verb} ${command}`), stderr: '',
      });
      expect(await invoke([verb, command], false)).toMatchObject({
        exitCode: 1, stderr: expect.stringContaining('hermitd start'),
      });
    }
    for (const command of ['install', 'uninstall']) {
      expect(await invoke(['watchdog', command], true)).toMatchObject({
        exitCode: 1, stderr: expect.stringContaining('The container runs its own watchdog.'),
      });
    }
  } finally { wd.cleanup(); }
});

describe('hermitd-docker restart build arguments', () => {
  for (const enabled of [false, true, undefined]) {
    test(`restart --build exports browser and transcription=${enabled}`, async () => {
      const wd = setupWorkdir();
      const proj = wd.dir;
      try {
        fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
        write(hermit(proj, 'config.json'), JSON.stringify({ browser: { enabled }, transcription: { enabled } }));
        write(path.join(proj, 'docker-compose.hermit.yml'), 'services: {}');
        write(path.join(proj, 'Dockerfile.hermit'), 'FROM ubuntu:26.04\n');
        const stub = path.join(proj, '.stub');
        fs.mkdirSync(stub);
        const callsFile = path.join(stub, 'docker-calls.txt');
        write(path.join(stub, 'docker'), '#!/bin/sh\n' + runtimeStub + 'echo "$HERMIT_BROWSER $HERMIT_TRANSCRIPTION $*" >> "$DOCKER_STUB_CALLS"\ncase "$*" in *"claude --version"*) echo "2.1.301";; *"ps --status running"*) echo hermit;; esac\n');
        fs.chmodSync(path.join(stub, 'docker'), 0o755);
        write(hermit(proj, 'bin', 'hermitd-run'), '#!/bin/sh\necho OK\n');
        fs.chmodSync(hermit(proj, 'bin', 'hermitd-run'), 0o755);
        const result = await runBash(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), {
          args: ['restart', '--build'], cwd: proj,
          env: { HOME: freshDockerHome(), PATH: `${stub}:${process.env.PATH}`, DOCKER_STUB_CALLS: callsFile },
        });
        expect(result.exitCode).toBe(0);
        const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n');
        expect(calls.some(line => line.includes(' build '))).toBe(true);
        // Compose calls only; the stale-sidecar check is a plain `docker ps`.
        const compose = calls.filter(line => line.includes(' compose '));
        expect(compose.length).toBeGreaterThan(0);
        expect(compose.every(line => line.startsWith(enabled === false ? '0 0 ' : '1 1 '))).toBe(true);
      } finally { wd.cleanup(); }
    });
  }
});

test.each([
  [['up'], 'curl'],
  [['restart'], 'git'],
  [['restart', '--build'], 'jq'],
])('Docker lifecycle %p renders config in the applied set before validation', async (args, pkg) => {
  const wd = setupWorkdir();
  const proj = wd.dir;
  try {
    fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
    write(path.join(proj, 'Dockerfile.hermit'), '# Generated by hermitd 0.0.1\nstale\n');
    write(path.join(proj, 'docker-compose.hermit.yml'), 'services: {}');
    const stub = path.join(proj, '.stub'); fs.mkdirSync(stub);
    write(path.join(stub, 'sleep'), '#!/bin/sh\nexit 0\n');
    write(path.join(stub, 'docker'), `#!/bin/sh
${runtimeStub}
case "$*" in
  *"config -q"*)
    for arg in "$@"; do
      case "$arg" in
        */docker-compose.hermit.yml) grep -q "$EXPECTED_PACKAGE" "$(dirname "$arg")/Dockerfile.hermit" || exit 42; break ;;
      esac
    done ;;
  *"ps --status running"*) echo hermit ;;
  *"claude --version"*) echo 2.1.325 ;;
esac
`);
    for (const name of ['sleep', 'docker']) fs.chmodSync(path.join(stub, name), 0o755);
    const home = freshDockerHome();
    write(hermit(proj, 'config.json'), JSON.stringify({ channels: {}, docker: { packages: [pkg] } }));
    const result = await runBash(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), {
      args, cwd: proj, env: { HOME: home, PATH: `${stub}:${process.env.PATH}`, EXPECTED_PACKAGE: pkg },
    });
    expect(result.exitCode).toBe(0);
    const set = appliedSet(proj, path.join(home, '.claude'))!;
    expect(fs.readFileSync(path.join(set, 'Dockerfile.hermit'), 'utf8')).toContain(`      ${pkg} &&`);
    expect(fs.readFileSync(path.join(proj, 'Dockerfile.hermit'), 'utf8')).toContain('stale');
  } finally { wd.cleanup(); }
});

test('Docker lifecycle pins approved inputs through build and refuses pending changes without a terminal', async () => {
  const wd = setupWorkdir();
  const project = wd.dir;
  const home = freshDockerHome();
  const configRoot = path.join(home, '.claude');
  const stub = path.join(project, 'stub');
  const callDir = path.join(stub, 'calls');
  const override = 'services: {hermit: {environment: [COLOR=approved]}}\n';
  try {
    fs.mkdirSync(hermit(project, 'bin'), { recursive: true });
    fs.mkdirSync(hermit(project, 'docker'), { recursive: true });
    fs.mkdirSync(stub);
    write(hermit(project, 'config.json'), JSON.stringify({ channels: {}, docker: { packages: [], security: { network: {
      enabled: true, dns_mode: 'enforce', subnet: '172.28.0.0/24', gateway: '172.28.0.1', netguard_ip: '172.28.0.2',
    } } }, browser: { enabled: false } }));
    write(path.join(project, 'docker-compose.hermit.yml'), 'services: {}\n');
    write(path.join(project, 'docker-compose.override.yml'), override);
    write(path.join(project, 'Dockerfile.hermit'), '# Generated by hermitd 0.0.1\nstale\n');
    write(path.join(project, '.env'), 'UID=4242\n');
    fs.writeFileSync(path.join(stub, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(callDir);
    // A bash fake docker: one Bun start per call made this chain too slow under CI load.
    // Each call records its argv (NUL-delimited), HERMIT_BROWSER and copies of the
    // override and contexts files it was given, numbered in call order.
    fs.writeFileSync(path.join(stub, 'docker'), `#!/usr/bin/env bash
${runtimeStub}
dir=${JSON.stringify(callDir)}
until mkdir "$dir/lock" 2>/dev/null; do :; done
n=$(( $(cat "$dir/count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$dir/count"
rmdir "$dir/lock"
printf '%s\\0' "$@" > "$dir/$n.args"
[ -z "\${HERMIT_BROWSER+x}" ] || printf '%s' "$HERMIT_BROWSER" > "$dir/$n.browser"
args=("$@"); last=-1; i=0
for arg in "$@"; do
  if [ "$i" -gt 0 ] && [ "\${args[i-1]}" = -f ]; then
    case "$arg" in
      *docker-compose.override.yml) cp "$arg" "$dir/$n.override" ;;
      *${contextsName}) cp "$arg" "$dir/$n.contexts" ;;
    esac
  fi
  [ "$arg" = -f ] && last=$i
  i=$((i + 1))
done
command=""; [ "$last" -lt 0 ] || command="\${args[last+2]-}"
if [ "$command" = build ] && [ "$SWAP" = yes ]; then
  printf 'services: {}\\n' > docker-compose.override.yml
  printf 'UID=99\\n' > .env
fi
case "$*" in
  *"ps --status running"*) echo hermit ;;
  *"config --services"*) printf 'hermit\\nhermit-netguard\\n' ;;
  *"claude --version"*) echo 2.1.325 ;;
  *"npm view"*) echo 2.1.325 ;;
  *await-upgrade*) echo '{"status":"ready"}' ;;
esac
`, { mode: 0o755 });
    const run = (args: string[], swap = false) => runBash(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), {
      args, cwd: project, env: { HOME: home, PATH: `${stub}:${process.env.PATH}`, SWAP: swap ? 'yes' : 'no' },
    });
    const read = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    const calls = () => fs.readdirSync(callDir).filter(name => name.endsWith('.args'))
      .map(name => Number.parseInt(name)).sort((x, y) => x - y).map(n => {
        const base = path.join(callDir, String(n));
        const args = fs.readFileSync(`${base}.args`, 'utf8').split('\0').slice(0, -1);
        const files = args.flatMap((arg, i) => arg === '-f' ? [args[i + 1]] : []);
        const contexts = read(`${base}.contexts`);
        return {
          args, files, command: args[args.lastIndexOf('-f') + 2], envFile: args[args.indexOf('--env-file') + 1],
          override: read(`${base}.override`), contexts: contexts && JSON.parse(contexts), browser: read(`${base}.browser`),
        };
      });
    const reset = () => { for (const name of fs.readdirSync(callDir)) fs.rmSync(path.join(callDir, name), { recursive: true }); };
    expect(await run(['up'])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('Recorded Docker approval baseline') });
    const set = appliedSet(project, configRoot)!;
    // Validate, cached netguard build, baseline container read, stale-sidecar checks (a plain
    // `docker ps -aq` per absent sidecar), start, then the health gate and the verdict inspect.
    const start = ['config', 'config', 'build', 'ps', 'config', '-aq', '-aq', 'up', 'ps', 'up', '--format', 'ps'];
    expect(calls().map(row => row.command)).toEqual(start);
    expect(calls().find(row => row.command === 'build')!.args.slice(-2)).toEqual(['build', 'hermit-netguard']);
    reset();
    expect((await run(['up'])).exitCode).toBe(0);
    expect(calls().map(row => row.command)).toEqual(start);
    reset();
    expect(await run(['restart', '--build'], true)).toMatchObject({ exitCode: 0 });
    const rebuild = calls().filter(row => row.args[0] === 'compose');
    expect(rebuild.find(row => row.command === 'up')?.override).toBe(override);
    expect(rebuild.some(row => row.args.slice(-3).join(' ') === 'build --no-cache hermit-netguard')).toBe(true);
    for (const row of rebuild) {
      expect(row.envFile).toBe(path.join(set, '.env'));
      expect(row.files.every((file: string) => file === '-' || file.startsWith(set + path.sep))).toBe(true);
      expect(row.contexts.services.hermit.build.context).toBe(set);
      expect(row.contexts.services['hermit-netguard'].build.context).toBe(path.join(set, '.hermit/docker'));
      expect(row.browser).toBe('0');
    }
    expect(fs.readFileSync(path.join(set, '.env'), 'utf8')).toBe('UID=4242\n');
    for (const args of [['up'], ['restart', '--build'], ['update', '--yes', '--cc-only']]) {
      reset();
      const declined = await run(args);
      expect(declined.exitCode).toBe(1);
      expect(declined.stdout).toContain('Run hermitd approve in a terminal');
      expect(declined.stderr).toContain('Nothing was applied');
      expect(calls().map(row => row.command).filter(command => ['build', 'down', 'up', 'run'].includes(command))).toEqual([]);
      expect(fs.existsSync(hermit(project, 'state', 'update-in-progress.json'))).toBe(false);
      if (args[0] === 'update') expect(declined.stderr).toContain('The upgrade inside the container already ran');
    }
  } finally { wd.cleanup(); }
});

describe('Docker lifecycle renders the credential proxy from the host-only store', () => {
  const { storeDir, writeBindings } = require('../scripts/lib/credproxy');
  function project(config: object) {
    const wd = setupWorkdir();
    const proj = wd.dir;
    fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
    write(hermit(proj, 'config.json'), JSON.stringify({ channels: {}, ...config }));
    write(path.join(proj, 'docker-compose.hermit.yml'), 'services: {}');
    write(path.join(proj, 'Dockerfile.hermit'), 'FROM ubuntu:26.04\n');
    const stub = path.join(proj, '.stub'); fs.mkdirSync(stub);
    const calls = path.join(stub, 'calls');
    write(path.join(stub, 'sleep'), '#!/bin/sh\nexit 0\n');
    write(path.join(stub, 'docker'), `#!/bin/sh\n${runtimeStub}
echo "$*" >> "${calls}"\ncase "$*" in\n  *"ps --status running"*) echo hermit ;;\n  *"claude --version"*) echo 2.1.325 ;;\nesac\n`);
    for (const name of ['sleep', 'docker']) fs.chmodSync(path.join(stub, name), 0o755);
    const configDir = path.join(proj, '..', path.basename(proj) + '-config');
    const run = (args: string[]) => runBash(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), {
      args, cwd: proj, env: { PATH: `${stub}:${process.env.PATH}`, HOME: configDir },
    });
    const store = () => storeDir(proj, path.join(configDir, '.claude'));
    const cleanup = () => { wd.cleanup(); fs.rmSync(configDir, { recursive: true, force: true }); };
    return { proj, run, store, configDir, cleanup, calls: () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '' };
  }

  test('stopped restart reports renderer skew before the ordinary stopped diagnostic', async () => {
    const p = project({});
    try {
      write(path.join(p.proj, '.stub/docker'), '#!/bin/sh\nexit 0\n');
      expect((await p.run(['restart'])).stderr).toContain('Container is not running');
      write(path.join(p.proj, 'Dockerfile.hermit'), '# Generated by hermitd 999.0.0\nFROM scratch');
      const r = await p.run(['restart']);
      expect(r.exitCode).toBe(42);
      expect(r.stderr).toContain('in the project on the host');
    } finally { p.cleanup(); }
  });

  test('newer renderer starts only on equivalent snapshots and blocks changed content before Docker', async () => {
    const p = project({ docker: { packages: [] } });
    try {
      const claude = path.join(p.proj, '.stub', 'claude');
      const list = [{ id: 'hermitd@custom', enabled: true, scope: 'user', installPath: path.dirname(SCRIPTS_DIR) }];
      write(claude, `#!/bin/sh\necho '${JSON.stringify(list)}'\n`);
      fs.chmodSync(claude, 0o755);
      const names = ['Dockerfile.hermit', 'docker-compose.hermit.yml'];
      for (const name of names) write(path.join(p.proj, name), '# Generated by hermitd 0.0.1\n');
      expect((await p.run(['up'])).exitCode).toBe(0);
      const root = path.join(p.configDir, '.claude');
      const old = appliedSet(p.proj, root)!;
      for (const name of names) {
        const bytes = fs.readFileSync(path.join(old, name), 'utf8');
        write(path.join(p.proj, name), bytes.replace(/hermitd \d+\.\d+\.\d+/, 'hermitd 999.0.0'));
      }
      const start = await p.run(['up', '--resume']);
      expect(start.exitCode).toBe(0);
      expect(start.stdout.match(/behind Docker renderer/g)).toHaveLength(1);
      expect(appliedSet(p.proj, root)).toBe(old);
      write(path.join(p.proj, '.env'), 'UNREFERENCED=ok\n');
      const restart = await p.run(['restart']);
      expect(restart.exitCode).toBe(0);
      expect(restart.stdout.match(/behind Docker renderer/g)).toHaveLength(1);
      fs.appendFileSync(path.join(p.proj, names[0]), 'RUN false\n');
      const before = p.calls();
      for (const args of [['up'], ['up', '--build'], ['restart'], ['restart', '--build']]) {
        const r = await p.run(args);
        expect(r.exitCode).toBe(42);
        expect(r.stdout + r.stderr).toContain('claude plugin marketplace update custom && claude plugin install hermitd@custom --scope local');
        expect(r.stdout + r.stderr).not.toContain('hermitd approve');
      }
      expect(p.calls()).toBe(before);
    } finally { p.cleanup(); }
  });

  for (const config of [{}, { docker: { security: { credential_proxy: { enabled: false } } } }]) {
    test(`renders when the store has a binding, config ${JSON.stringify(config)}`, async () => {
      const p = project(config);
      try {
        writeBindings(p.store(), p.proj, [{ host: 'api.example.com', header: 'X-Key', secret: 'k' }]);
        const r = await p.run(['restart']);
        expect(r.exitCode).toBe(0);
        expect(fs.existsSync(path.join(p.store(), 'sidecar/envoy.yaml'))).toBe(true);
        expect(r.stdout).toContain('Credential proxy: some mapped headers have no value yet');
      } finally { p.cleanup(); }
    });
  }

  test('does nothing without a binding while the proxy is off', async () => {
    const p = project({});
    try {
      const r = await p.run(['up']);
      expect(r.exitCode).toBe(0);
      expect(fs.existsSync(p.store())).toBe(false);
      expect(r.stdout + r.stderr).not.toContain('Credential proxy');
    } finally { p.cleanup(); }
  });

  test('an enabled proxy without a binding gets an empty config to start on', async () => {
    const p = project({ docker: { security: { credential_proxy: { enabled: true } } } });
    try {
      const r = await p.run(['up']);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(p.store(), 'sidecar/envoy.yaml'), 'utf8')).static_resources.listeners).toHaveLength(1);
      expect(fs.existsSync(path.join(p.store(), 'agent'))).toBe(true);
    } finally { p.cleanup(); }
  });

  function stubDocker(p: { proj: string }, cases: string) {
    const stub = path.join(p.proj, '.stub');
    write(path.join(stub, 'docker'), `#!/bin/sh\n${runtimeStub}
echo "$*" >> "${path.join(stub, 'calls')}"\ncase "$*" in\n  *"ps --status running"*) echo hermit ;;\n  *"claude --version"*) echo 2.1.325 ;;\n${cases}\nesac\n`);
    fs.chmodSync(path.join(stub, 'docker'), 0o755);
  }

  test('a failed cached netguard build stops plain restart before anything is stopped', async () => {
    const p = project({});
    try {
      stubDocker(p, '  *"config --services"*) printf "hermit\\nhermit-netguard\\n" ;;\n  *" build hermit-netguard"*) exit 1 ;;');
      const r = await p.run(['restart']);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain('Netguard build failed: the running stack was left as it is.');
      expect(p.calls()).toContain('build hermit-netguard');
      expect(p.calls()).not.toContain(' down');
    } finally { p.cleanup(); }
  });

  test('a no-terminal stop is sent to chat once per candidate; an undelivered notice says so', async () => {
    const p = project({});
    try {
      fs.mkdirSync(hermit(p.proj, 'state'), { recursive: true });
      const plugins = JSON.stringify([{ id: 'hermitd@m', enabled: true, installPath: '/core', scope: 'user' }]);
      const reply = path.join(p.proj, '.stub', 'reply');
      write(reply, 'OK');
      stubDocker(p, `  *"plugin list --json"*) echo '${plugins}' ;;\n  *"bun /core/scripts/approval-notice.ts .hermit"*) cat "${reply}" ;;`);
      expect((await p.run(['up'])).exitCode).toBe(0);
      const started = JSON.parse(fs.readFileSync(hermit(p.proj, 'state', 'docker-approval.json'), 'utf8'));
      expect(started.status).toBe('approved');
      expect(started.deployed).toBe(started.approved);
      write(path.join(p.proj, 'docker-compose.override.yml'), 'services: {}\n');
      const first = await p.run(['restart']);
      expect(first.exitCode).toBe(1);
      expect(first.stderr).toContain("The agent's chat was told");
      const note = JSON.parse(fs.readFileSync(hermit(p.proj, 'state', 'docker-approval.json'), 'utf8'));
      expect(note).toMatchObject({ status: 'pending', notified: true });
      const second = await p.run(['restart']);
      expect(second.exitCode).toBe(1);
      expect(second.stderr).not.toContain('chat');
      expect(p.calls().match(/approval-notice/g)).toHaveLength(1);
      expect(p.calls()).not.toContain(' down');

      write(path.join(p.proj, 'docker-compose.override.yml'), 'services: {a: {}}\n');
      write(reply, '{"error":"no_channel"}');
      const third = await p.run(['restart']);
      expect(third.stderr).toContain('The approval notice was not delivered to chat ({"error":"no_channel"})');
      expect(p.calls()).toContain('harness-request /hermitd:hermit-doctor');
      expect(JSON.parse(fs.readFileSync(hermit(p.proj, 'state', 'docker-approval.json'), 'utf8')).notified).toBe(false);
      // The send is retried on the next run; the doctor fallback is asked once per candidate.
      const fourth = await p.run(['restart']);
      expect(fourth.stderr).toContain('The approval notice was not delivered to chat');
      expect(p.calls().match(/approval-notice/g)).toHaveLength(3);
      expect(p.calls().match(/harness-request \/hermitd:hermit-doctor/g)).toHaveLength(1);
    } finally { p.cleanup(); }
  });

  test('a sidecar the configuration no longer has is removed by its labels between stop and start', async () => {
    const p = project({});
    try {
      stubDocker(p, '  *"config --services"*) echo hermit ;;\n  *"com.docker.compose.service=hermit-credproxy"*) echo abc123 ;;');
      const r = await p.run(['restart']);
      expect(r.exitCode).toBe(0);
      const lines = p.calls().split('\n');
      const removed = lines.findIndex(line => line === 'rm -f abc123');
      expect(removed).toBeGreaterThan(lines.findIndex(line => line.endsWith(' down')));
      expect(removed).toBeLessThan(lines.findIndex(line => line.endsWith(' up -d')));
      expect(lines.find(line => line.startsWith('ps -aq'))).toContain(`label=com.docker.compose.project.working_dir=${p.proj}`);
      expect(p.calls()).not.toContain('--remove-orphans');
    } finally { p.cleanup(); }
  });

  test('a failed render stops restart before anything is stopped', async () => {
    const p = project({});
    try {
      fs.mkdirSync(p.store(), { recursive: true });
      fs.writeFileSync(path.join(p.store(), 'map.json'), '{not json');
      const r = await p.run(['restart']);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain('Credential proxy render failed');
      expect(r.stderr).toContain('credential change was not applied');
      expect(p.calls()).not.toContain('down');
      expect(p.calls()).not.toContain('up -d');
    } finally { p.cleanup(); }
  });
});
