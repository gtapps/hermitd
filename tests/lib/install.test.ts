import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true }); });
const installer = path.resolve(import.meta.dir, '../../scripts/install.sh');

/** Runs the installer's last steps in a folder that holds an agent. `answer` is what the host command prints. */
async function finish(answer: string | null, state = false) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-install-'))); roots.push(home);
  const project = path.join(home, 'agent');
  fs.mkdirSync(path.join(project, '.hermit', state ? 'state' : ''), { recursive: true });
  fs.writeFileSync(path.join(project, '.hermit/config.json'), '{}');
  if (answer !== null) {
    const scripts = path.join(home, 'config/plugins/marketplaces/hermitd/plugins/hermitd/scripts');
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(path.join(scripts, 'hermitd-exec.sh'), `printf '%s' "$*" > "$HOME/asked"\necho '${answer}'\n`);
  }
  const child = Bun.spawn(['bash', '-c', '. "$1"; install_host_command; closing_block', '-', installer], {
    cwd: project, env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'config') }, stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { stdout, exitCode, asked: answer === null ? null : fs.readFileSync(path.join(home, 'asked'), 'utf8') };
}

test('a clone gets the host command and is sent to the restore guide', async () => {
  const result = await finish('OK');
  expect(result).toMatchObject({ exitCode: 0, asked: 'hermitd-cli install' });
  expect(result.stdout).toContain('.local/bin/hermitd');
  expect(result.stdout).toContain('docs/backup.md#restore');
  expect(result.stdout).not.toContain('hermitd-update');
});
test('an agent already on this machine is told to update', async () => {
  const result = await finish('OK', true);
  expect(result.stdout).toContain('.hermit/bin/hermitd-update');
  expect(result.stdout).not.toContain('docs/backup.md');
});
test('a skipped or impossible install is reported and does not stop the installer', async () => {
  const skip = '{"status":"skip","reason":"foreign_target"}';
  expect(await finish(skip)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(`command not installed: ${skip}`) });
  expect(await finish(null)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('marketplace copy was not found') });
});

/** Runs `restore` with stand-ins for the tools it installs. `host` is what each command of the marketplace copy does. */
async function restore(args: (home: string) => string[], host = 'if [ "$2" = install ]; then echo OK; else mkdir "$5"; echo "Next: start it"; fi', plugin = 'exit 0') {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-install-'))); roots.push(home);
  const scripts = path.join(home, 'config/plugins/marketplaces/hermitd/plugins/hermitd/scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(home, 'agent.tar.gz'), '');
  fs.writeFileSync(path.join(scripts, 'hermitd-exec.sh'), `echo "\${HERMITD_INSTALLER:-} $PWD: $*" >> "$HOME/asked"\n${host}\n`);
  const stubs = 'load_floors() { :; }; ensure_claude() { :; }; ensure_unzip() { :; }; ensure_bun() { :; }; ensure_tmux() { :; }';
  const child = Bun.spawn(['bash', '-c', `. "$1"; ${stubs}; claude() { if [ "$2" = install ]; then ${plugin}; fi; }; shift; main restore "$@"`, '-', installer, ...args(home)], {
    cwd: home, env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'config') }, stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const log = path.join(home, 'asked');
  return { home, stdout, stderr, exitCode, asked: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('restore brings the agent back first, then installs in its folder, and ends with the next steps', async () => {
  const r = await restore(() => ['agent.tar.gz', 'new one']);
  expect(r).toMatchObject({ exitCode: 0, asked: [`1 ${r.home}: hermitd-cli restore agent.tar.gz --target new one`, ` ${r.home}/new one: hermitd-cli install`] });
  expect(r.stdout.trimEnd()).toContain('Next: start it');
  expect(r.stdout).not.toContain('hermitd-update');
});
test('restore stops at the first step that fails, and says what to do', async () => {
  for (const args of [[], ['agent.tar.gz'], ['none.tar.gz', 'new']]) expect(await restore(() => args)).toMatchObject({ exitCode: 1, asked: [] });
  const refused = await restore(() => ['agent.tar.gz', 'new'], 'echo "it is damaged" >&2; exit 1');
  expect(refused).toMatchObject({ exitCode: 1, asked: [expect.stringContaining('restore')] });
  expect(refused.stderr).toContain('it is damaged');
  const noPlugin = await restore(() => ['agent.tar.gz', 'new'], undefined, 'echo offline; return 1');
  expect(noPlugin).toMatchObject({ exitCode: 1, asked: [expect.stringContaining('restore')] });
  expect(noPlugin.stderr).toContain('claude plugin install hermitd');
  const noCommand = await restore(() => ['agent.tar.gz', 'new'], 'if [ "$2" = install ]; then echo no; else mkdir "$5"; fi');
  expect(noCommand.exitCode).toBe(1);
  expect(noCommand.stderr).toContain('hermitd-cli install');
});
