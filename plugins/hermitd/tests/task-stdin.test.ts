import { it, expect } from 'bun:test';
import path from 'node:path';
import { taskFixture } from './helpers/tasks';
import { SCRIPTS_DIR } from './helpers/run';

const TASK = path.join(SCRIPTS_DIR, 'task.ts');

// Bun hands a spawned process its 'pipe' stdin as a socket, the same kind Claude Code's Bash tool leaves open.
function spawnTask(f: ReturnType<typeof taskFixture>, cmd: string[]) {
  return Bun.spawn(cmd, { cwd: path.dirname(f.dir), env: { ...process.env, AGENT_DIR: f.dir }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
}

it('refuses a verb that needs text when an open stdin never sends any', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open();
    const before = f.text(id);
    const calls = [['note', '--check', 'true'], ['lesson'], ['block', '--result-stdin'], ['cancel', '--reason-stdin'], ['report', '--as', 'worker:a', '--kind', 'done']];
    await Promise.all(calls.map(async ([verb, ...flags]) => {
      const proc = spawnTask(f, [process.execPath, TASK, verb, f.dir, id, ...flags]);
      const killer = setTimeout(() => proc.kill(), 15_000);
      expect(await proc.exited).toBe(1);
      clearTimeout(killer);
      const result = JSON.parse(await new Response(proc.stdout).text());
      expect(result.error).toBe('no_text_on_stdin');
      expect(result.next).toContain('| task');
    }));
    expect(f.text(id)).toBe(before);
  } finally { f.cleanup(); }
}, 20_000);

it('waits for slow text from a shell pipe and for the rest of a started write', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open();
    const { id: other } = await f.open();
    const piped = spawnTask(f, ['bash', '-c', '(sleep 4; echo "late pipe text") | "$@"', '_', process.execPath, TASK, 'note', f.dir, id]);
    const written = spawnTask(f, [process.execPath, TASK, 'note', f.dir, other]);
    written.stdin.write('first part, ');
    written.stdin.flush();
    await Bun.sleep(4000);
    written.stdin.write('second part');
    written.stdin.end();
    expect(await Promise.all([piped.exited, written.exited])).toEqual([0, 0]);
    expect(f.text(id)).toContain('late pipe text');
    expect(f.text(other)).toContain('first part, second part');
  } finally { f.cleanup(); }
}, 20_000);
