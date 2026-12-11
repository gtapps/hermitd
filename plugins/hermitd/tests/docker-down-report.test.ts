import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { freshDirFactory, write } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-docker-report-');
afterAll(cleanup);

async function run(mode: string, stdin = '') {
  const bin = freshDir();
  const stub = path.join(bin, 'docker');
  write(stub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$DOCKER_CALLS"
case "$*" in
  'rm -f hermitd-probe-'*) ;;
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
    args: ['cid'], stdin, env: {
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
  expect(calls.filter(line => line.startsWith('run --rm --name hermitd-probe-'))).toHaveLength(2);
  expect(calls.some(line => line.startsWith('rm -f'))).toBe(false);
});
