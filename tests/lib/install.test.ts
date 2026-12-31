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
