import { expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir } from './workdir';
import { runScript, PLUGIN_ROOT } from './run';
import { mutateTask, pendingDecision, readTasks } from '../../scripts/lib/tasks';
import { recordDecisionAttempts } from '../../scripts/lib/decisions';
import { parseTaskFlags } from '../../scripts/task';

/**
 * A task verb through the shared writer, in-process, for tests that only need
 * the record. `task.ts` chat routing (thread classification) is skipped; tests
 * of the CLI itself keep spawning it.
 */
export function seedTask(dir: string, verb: string, id: string | undefined, args: string[] = [], input = ''): any {
  return mutateTask(dir, verb, id, parseTaskFlags(verb, [...args]), input);
}

/** Record that these admin questions were asked in a chat, as a send there does. */
export function markAsked(dir: string, chat: string, ids = readTasks(dir).filter(task => pendingDecision(task)?.authority === 'admin').map(task => task.id)): void {
  const keys = readTasks(dir).filter(task => ids.includes(task.id)).map(task => `${task.id}:${pendingDecision(task)!.generation}`);
  expect(recordDecisionAttempts(dir, keys, Date.now(), true, [chat])).toBe(true);
}

/** `task.ts open` against an arbitrary hermit dir, filling the flags a record always needs. */
export function openTask(cwd: string, dir: string, args: string[] = []) {
  const fill = (flag: string, value: string) => args.includes(flag) ? [] : [flag, value];
  return runScript('task.ts', { cwd, env: { AGENT_DIR: dir }, args: ['open', dir,
    ...fill('--title', 'Review result'), ...fill('--requester', 'discord:u1'), ...fill('--done', 'Result verified'), ...args] });
}

export function taskFixture() {
  const wd = setupWorkdir();
  const dir = path.join(wd.dir, '.hermit');
  const put = (name: string, value: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  put('config.json', { chat_commands: { $access: 1 } });
  put('state/runtime.json', {});
  const run = (verb: string, args: string[] = [], stdin = '') => runScript('task.ts', { cwd: wd.dir, env: { AGENT_DIR: dir }, args: [verb, dir, ...args], stdin });
  const ok = async (verb: string, args: string[] = [], stdin = '') => {
    const r = await run(verb, args, stdin);
    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout);
  };
  const open = async (args: string[] = []) => {
    const r = await openTask(wd.dir, dir, args);
    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout);
  };
  return { ...wd, dir, put, run, ok, open, text: (id: string) => fs.readFileSync(path.join(dir, 'tasks', `${id}.md`), 'utf8') };
}
export async function taskLib(): Promise<any> {
  const file = path.join(PLUGIN_ROOT, 'scripts/lib/tasks.ts');
  expect(fs.existsSync(file)).toBe(true);
  return import(file);
}
