import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readStartupMeta } from '../scripts/lib/docker-runtime';
import { runScript } from './helpers/run';
import { freshDirFactory, write } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-docker-report-');
afterAll(cleanup);

async function run(mode: string, stdin = '', repair = 'managed') {
  const bin = freshDir();
  const stub = path.join(bin, 'docker');
  write(stub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$DOCKER_CALLS"
case "$*" in
  'rm -f hermitd-probe-'*) ;;
  'inspect --format {{range .Config.Env}}'*) echo CLAUDE_CONFIG_DIR=/custom ;;
  'inspect --format {{json .Mounts}} cid') echo '[{"Type":"volume","Name":"persistent","Destination":"/custom"}]' ;;
  *'src=persistent,dst=/config,readonly'*)
    case "$DOCKER_MODE" in
      stale) echo '{"required_bun_version":">=9.0.0"}' ;;
      outdated) echo '{"required_bun_version":">=1.5.0"}' ;;
      *) echo '{"required_bun_version":">=1.4.5"}' ;;
    esac ;;
  "inspect --format {{.State.Status}} {{.State.ExitCode}} {{.RestartCount}} cid")
    printf 'restarting 127 4\\n' ;;
  'inspect --format {{.Image}} cid')
    if [ "$DOCKER_MODE" != missing ]; then printf 'sha256:image\\n'; fi ;;
  'run --rm --name '"hermitd-probe-"*' --pull never --network none --entrypoint sh sha256:image -c bun --version')
    case "$DOCKER_MODE" in
      missing-bun) printf '%0301dEND\\n' 0 >&2; exit 127 ;;
      unavailable) printf 'No such image\\n' >&2; exit 125 ;;
      timeout) exec tail -f /dev/null ;;
      *) printf '1.4.5\\n' ;;
    esac ;;
  'run --rm --name '"hermitd-probe-"*' --pull never --network none --entrypoint sh sha256:image -c claude --version')
    printf '2.1.336 (Claude Code)\\n' ;;
  *) exit 125 ;;
esac
`);
  fs.chmodSync(stub, 0o755);
  const result = await runScript('lib/docker-down-report.ts', {
    args: ['cid', repair], stdin, env: {
      PATH: `${bin}:${process.env.PATH}`, DOCKER_MODE: mode, DOCKER_CALLS: path.join(bin, 'calls'),
      ...(mode === 'timeout' ? { HERMIT_DOCKER_PROBE_TIMEOUT_MS: '500' } : {}),
    },
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe('');
  return { checks: JSON.parse(result.stdout).checks, calls: fs.readFileSync(path.join(bin, 'calls'), 'utf8').trim().split('\n') };
}

const report = async (mode: string, stdin = '') => (await run(mode, stdin)).checks;

test('reports container status and both runtime versions with bounded log lines', async () => {
  const log = Array.from({ length: 22 }, (_, i) => `line ${i} ${'x'.repeat(310)}`);
  const [container, image] = await report('ok', log.join('\n') + '\n');
  expect(container).toEqual({
    id: 'container', status: 'fail',
    detail: ['Container is restarting (exit 127, 4 restarts)', ...log.slice(-20).map(line => line.slice(0, 300))].join('\n'),
  });
  expect(image).toEqual({ id: 'image', status: 'ok', detail: 'bun 1.4.5; claude 2.1.336 (Claude Code)' });
});

test('exit 127 offers a rebuild with the parsed Claude version and capped probe output', async () => {
  const [, image] = await report('missing-bun');
  expect(image).toEqual({
    id: 'image', status: 'fail',
    diagnosis: `bun --version (exit 127): ${'0'.repeat(300)}`,
    detail: `bun --version (exit 127): ${'0'.repeat(300)}\n\`hermitd doctor --fix\` rebuilds the image`,
    fix: 'rebuild', installed_version: '2.1.336',
  });
});

test.each([
  ['unavailable', 'No such image'],
  ['missing', 'No image ID found'],
  ['timeout', 'timed out after 0.5 seconds'],
])('image probe %s warns without a rebuild', async (mode, reason) => {
  const [, image] = await report(mode);
  expect(image).toEqual({ id: 'image', status: 'warn', detail: expect.stringContaining(reason) });
});

test('a timed-out probe removes its named container and still warns', async () => {
  const { checks: [, image], calls } = await run('timeout');
  expect(image).toEqual({ id: 'image', status: 'warn', detail: expect.stringContaining('timed out after 0.5 seconds') });
  const name = calls.find(line => line.startsWith('run --rm --name '))?.split(' ')[3] ?? '';
  expect(name).toMatch(/^hermitd-probe-[0-9a-f-]{36}$/);
  expect(calls).toContain(`rm -f ${name}`);
});

test('a probe that finishes removes nothing by name', async () => {
  const { calls } = await run('ok');
  expect(calls.filter(line => line.startsWith('run --rm --name hermitd-probe-'))).toHaveLength(3);
  expect(calls.some(line => line.startsWith('rm -f'))).toBe(false);
});

test('a working Bun below the persisted floor fails and only offers a compatible rebuild', async () => {
  const [, image] = await report('outdated');
  expect(image).toMatchObject({ status: 'fail', detail: expect.stringContaining('1.4.5 is below required 1.5.0'), fix: 'rebuild' });
  expect((await run('outdated', '', 'custom')).checks[1].fix).toBeUndefined();
  const [, stale] = await report('stale');
  expect(stale.detail).toContain('Update the host core');
  expect(stale.fix).toBeUndefined();
});

test('startup metadata prefers the entrypoint root, then a unique core from any marketplace', () => {
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, 'plugins'));
  const read = () => spawnSync('sh', ['-c', readStartupMeta.replace('cd /config', 'cd .')], { cwd: dir, encoding: 'utf8' });
  const install = (name: string, version: string) => {
    const base = path.join(dir, 'plugins/marketplaces', name, 'plugins/hermitd');
    fs.mkdirSync(path.join(base, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(base, '.claude-plugin'));
    write(path.join(base, '.claude-plugin/plugin.json'), '{"name":"hermitd"}');
    write(path.join(base, '.claude-plugin/hermit-meta.json'), JSON.stringify({ required_bun_version: version }));
  };
  write(path.join(dir, 'plugins/installed_plugins.json'), '{"plugins":{"other@market":[]}}');
  expect(read().stdout.trim()).toBe('empty');
  write(path.join(dir, 'plugins/installed_plugins.json'), '{"plugins":{"hermitd@fork":[]}}');
  expect(read().status).not.toBe(0);
  install('fork', '1.6.0');
  expect(read().stdout).toContain('1.6.0');
  install('second', '1.7.0');
  expect(read().status).not.toBe(0);
  install('hermitd', '1.8.0');
  expect(read().stdout).toContain('1.8.0');
});
