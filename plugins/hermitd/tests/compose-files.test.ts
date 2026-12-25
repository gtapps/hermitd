import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { composeFiles, composeInvocation } from '../scripts/lib/compose-files';
import { approveProject, contextsName } from '../scripts/lib/approval';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit compose files ');
afterAll(cleanup);

test.each([[false, false], [true, false], [false, true], [true, true]])('compose stack: security=%s override=%s', (security, override) => {
  const dir = freshDir();
  const files = ['docker-compose.hermit.yml'];
  if (security) files.push('docker-compose.security.yml');
  if (override) files.push('docker-compose.override.yml');
  for (const file of files) fs.writeFileSync(path.join(dir, file), '');
  // The folder is given, so this needs no Docker.
  expect(composeFiles(dir, dir)).toEqual(files.flatMap(file => ['-f', path.join(dir, file)]));
});
test('host callers resolve the applied stack and container callers retain the project stack', async () => {
  const project = freshDir();
  const home = freshDir();
  const base = path.join(project, 'docker-compose.hermit.yml');
  fs.writeFileSync(base, 'services: {}\n');
  const result = await approveProject(project, { configRoot: path.join(home, '.claude'), report: () => {} });
  expect(result.code).toBe(0);
  const set = result.applied!;
  fs.writeFileSync(path.join(project, 'docker-compose.override.yml'), 'services: {}\n');
  const module = path.resolve(import.meta.dir, '../scripts/lib/compose-files.ts');
  const code = `import { composeFiles } from ${JSON.stringify(module)};
console.log(JSON.stringify(composeFiles(process.argv[1], process.argv[1])));`;
  for (const container of ['', 'docker']) {
    const child = Bun.spawn([process.execPath, '-e', code, project], {
      env: { ...process.env, HOME: home, container }, stdout: 'pipe',
    });
    const args = JSON.parse(await new Response(child.stdout).text());
    expect(await child.exited).toBe(0);
    expect(args).toEqual(container
      ? ['-f', base, '-f', path.join(project, 'docker-compose.override.yml')]
      : ['--project-directory', project, '--env-file', path.join(set, '.env'),
        '-f', path.join(set, 'docker-compose.hermit.yml'), '-f', path.join(set, contextsName)]);
  }
});

function stackProject(browser: boolean): string {
  const project = freshDir();
  fs.writeFileSync(path.join(project, 'docker-compose.hermit.yml'), 'services: {}\n');
  fs.mkdirSync(path.join(project, '.hermit/state'), { recursive: true });
  fs.writeFileSync(path.join(project, '.hermit/config.json'), JSON.stringify({ browser: { enabled: browser } }));
  return project;
}

test('composeInvocation: a pinned set supplies the stack and its own config', async () => {
  const project = stackProject(false);
  const result = await approveProject(project, { configRoot: path.join(freshDir(), '.claude'), report: () => {} });
  const set = result.applied!;
  fs.writeFileSync(path.join(project, '.hermit/config.json'), JSON.stringify({ transcription: { enabled: false } }));
  expect(composeInvocation(project, set, ['up', '-d'])).toEqual({
    argv: ['docker', 'compose', '--project-directory', project, '--env-file', path.join(set, '.env'),
      '-f', path.join(set, 'docker-compose.hermit.yml'), '-f', path.join(set, contextsName), 'up', '-d'],
    env: { HERMIT_BROWSER: '0', HERMIT_TRANSCRIPTION: '1' },
  });
});

test('composeInvocation: an unapproved project uses its own stack and config', () => {
  const project = stackProject(true);
  expect(composeInvocation(project, '', ['ps'])).toEqual({
    argv: ['docker', 'compose', '-f', path.join(project, 'docker-compose.hermit.yml'), 'ps'],
    env: { HERMIT_BROWSER: '1', HERMIT_TRANSCRIPTION: '1' },
  });
});

test('--print emits the argv, an empty field, then the env pairs', async () => {
  const project = stackProject(true);
  const child = Bun.spawn([process.execPath, path.resolve(import.meta.dir, '../scripts/lib/compose-files.ts'), project, '', '--print', 'ps', '-q'], {
    env: { ...process.env, HOME: freshDir() }, stdout: 'pipe',
  });
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(out.split('\0').slice(0, -1)).toEqual(['docker', 'compose', '-f', path.join(project, 'docker-compose.hermit.yml'), 'ps', '-q',
    '', 'HERMIT_BROWSER=1', 'HERMIT_TRANSCRIPTION=1']);
});

for (const compose of [true, false]) {
  test(`terminal review on old Bun through ${compose ? 'compose-files' : 'approve'}`, async () => {
    const core = freshDir();
    const project = freshDir();
    const home = freshDir();
    for (const dir of ['scripts', '.claude-plugin']) {
      fs.cpSync(path.resolve(import.meta.dir, '..', dir), path.join(core, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(core, '.claude-plugin/hermit-meta.json'), '{"required_bun_version":">=99.0.0"}');
    fs.mkdirSync(path.join(project, '.hermit/state'), { recursive: true });
    fs.writeFileSync(path.join(project, '.hermit/config.json'), '{}');
    const base = path.join(project, 'docker-compose.hermit.yml');
    const fd = path.join(home, 'approved');
    const run = async () => {
      const args = compose ? [path.join(core, 'scripts/lib/compose-files.ts'), project, '', '--approve']
        : [path.join(core, 'scripts/approve.ts'), project];
      const chunks: Buffer[] = [];
      const child = Bun.spawn(['bash', '-c', 'exec "$@" 3>"$FD"', '_', process.execPath, ...args], {
        env: { ...process.env, FD: fd, HOME: home, CLAUDE_CONFIG_DIR: home, container: '' },
        terminal: { data: (_, chunk) => chunks.push(Buffer.from(chunk)) },
      });
      const code = await child.exited;
      child.terminal?.close();
      return { code, text: Buffer.concat(chunks).toString() };
    };
    expect(await run()).toMatchObject({ code: 1, text: expect.stringContaining('[hermit] No docker-compose.hermit.yml found') });
    fs.writeFileSync(base, 'services: {}');
    expect((await run()).code).toBe(0);
    expect((await run()).code).toBe(0);
    if (compose) expect(fs.existsSync(fs.readFileSync(fd, 'utf8'))).toBe(true);
    fs.writeFileSync(base, 'services: {hermit: {}}');
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.text).toContain(`Bun ${Bun.version} is below hermitd's minimum 99.0.0`);
    expect(result.text).not.toContain('Apply these changes?');
    expect(fs.readFileSync(fd, 'utf8')).toBe('');
    expect(JSON.parse(fs.readFileSync(path.join(project, '.hermit/state/docker-approval.json'), 'utf8')))
      .toMatchObject({ status: 'pending', notified: true });
  });
}
