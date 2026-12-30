// The versions a `started` row records (lib/routines/run-versions.ts), through the
// real scripts: both ways a routine starts, and each fact that cannot be read.
//
// Usage: bun run test hermitd -- tests/routine-run-versions.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { writeRegistryEntry } from './helpers/registry-fixture';
import { runScript } from './helpers/run';
import { withDir } from './helpers/workdir';

const HERMITD = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '../.claude-plugin/plugin.json'), 'utf8')).version;
const SESSION = 'session-one';
/** No process has it, so the version is found without probing one, as from a sandboxed shell. */
const PID = 2147483646;

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();

/** The agent's folder as its own repository; `.hermit/state/` is ignored, as an install does. */
function repository(dir: string): string {
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.hermit/state/\nconfig-dir/\nbin/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'one');
  return git(dir, 'rev-parse', 'HEAD');
}

function session(dir: string, patch: Record<string, unknown> = {}): void {
  const configDir = path.join(dir, 'config-dir');
  writeRegistryEntry(configDir, PID, { sessionId: SESSION, version: '2.1.358', ...patch });
  fs.writeFileSync(path.join(dir, '.hermit/state/runtime.json'), JSON.stringify({ session_pid: PID, config_dir: configDir }));
}

async function start(dir: string, args = ['precheck', 'brief', 'monitor'], env: Record<string, string> = {}) {
  await runScript('routines.ts', { args, cwd: dir, env: { CLAUDE_CODE_SESSION_ID: SESSION, ...env } });
  const { ts, routine_id, event, delivery, ...versions } = rows(dir).findLast(r => r.event === 'started');
  return versions;
}

/** The real Git behind a script that first runs `cases` on its arguments. */
function fakeGit(dir: string, cases: string): Record<string, string> {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in ${cases} esac\nexec "${Bun.which('git')}" "$@"\n`, { mode: 0o755 });
  return { PATH: `${bin}:${process.env.PATH}` };
}

const rows = (dir: string): any[] =>
  fs.readFileSync(path.join(dir, '.hermit/state/routine-metrics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

describe('versions on a started row', () => {
  test.each([['monitor'], ['cron-create']])('a %s start carries them and its end does not', withDirArg(async (dir, delivery) => {
    const commit = repository(dir);
    session(dir);
    expect(await start(dir, ['precheck', 'brief', delivery]))
      .toEqual({ hermitd: HERMITD, claude_code: '2.1.358', commit, dirty: false, session_id: SESSION });
    await runScript('routines.ts', { args: ['finish', 'brief', delivery], cwd: dir, env: { CLAUDE_CODE_SESSION_ID: SESSION } });
    expect(Object.keys(rows(dir).at(-1)).sort()).toEqual(['delivery', 'event', 'routine_id', 'ts']);
  }));

  test('a new file sets dirty, also when the repository hides untracked files', withDir(async (dir) => {
    const commit = repository(dir);
    git(dir, 'config', 'status.showUntrackedFiles', 'no');
    fs.writeFileSync(path.join(dir, 'new-skill.md'), 'x');
    expect(await start(dir)).toMatchObject({ commit, dirty: true });
  }));

  test('a new file in a submodule sets dirty, also when the repository ignores submodules', withDir(async (dir) => {
    const sub = path.join(dir, 'sub');
    git(dir, 'init', '-q', 'sub');
    git(sub, 'commit', '-q', '--allow-empty', '-m', 'one');
    const commit = repository(dir);
    git(dir, 'config', 'diff.ignoreSubmodules', 'all');
    expect(await start(dir)).toMatchObject({ commit, dirty: false });
    fs.writeFileSync(path.join(sub, 'new'), '');
    expect(await start(dir)).toMatchObject({ commit, dirty: true });
  }));

  test('no Git leaves out the Git fields, and no commit yet only the commit', withDir(async (dir) => {
    session(dir);
    const rest = { hermitd: HERMITD, claude_code: '2.1.358', session_id: SESSION };
    expect(await start(dir)).toEqual(rest);
    git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'HEAD'), 'not a commit');
    expect(await start(dir)).toEqual({ ...rest, dirty: true });
  }));

  test('a folder inside a larger repository does not claim its commit', withDir(async (dir) => {
    repository(dir);
    const agent = path.join(dir, 'agent');
    fs.mkdirSync(path.join(agent, '.hermit/state'), { recursive: true });
    fs.writeFileSync(path.join(agent, '.hermit/config.json'), JSON.stringify({ routines: [{ id: 'brief', schedule: '0 9 * * *', enabled: true }] }));
    expect(await start(agent)).toEqual({ hermitd: HERMITD, session_id: SESSION });
  }));

  // Each call alone fits in the limit, so only a shared one stops status, which ignores SIGTERM.
  // Its child would leave the mark, as a clean filter could, unless it is killed as well.
  test('a slow Git leaves dirty unknown once the shared limit is spent', withDir(async (dir) => {
    const commit = repository(dir);
    expect(await start(dir, undefined, fakeGit(dir, "*rev-parse*) sleep 0.8;; *status*) trap '' TERM; sh -c 'sleep 1.7; touch bin/ran';;")))
      .toEqual({ hermitd: HERMITD, commit, session_id: SESSION });
    await Bun.sleep(1500);
    expect(fs.existsSync(path.join(dir, 'bin', 'ran'))).toBe(false);
  }));

  test("the repository's file watcher hook does not run", withDir(async (dir) => {
    const commit = repository(dir);
    const hook = path.join(dir, 'bin', 'watch');
    fs.mkdirSync(path.dirname(hook));
    fs.writeFileSync(hook, '#!/bin/sh\ntouch "$(dirname "$0")/ran"\n', { mode: 0o755 });
    git(dir, 'config', 'core.fsmonitor', hook);
    expect(await start(dir)).toMatchObject({ commit, dirty: false });
    expect(fs.existsSync(path.join(dir, 'bin', 'ran'))).toBe(false);
  }));

  test('a status that warns and lists nothing leaves dirty unknown', withDir(async (dir) => {
    const commit = repository(dir);
    expect(await start(dir, undefined, fakeGit(dir, '*status*) echo "warning: could not open directory" >&2;;')))
      .toEqual({ hermitd: HERMITD, commit, session_id: SESSION });
  }));

  test("another session's file, or none, leaves out the Claude Code version", withDir(async (dir) => {
    expect(await start(dir)).not.toHaveProperty('claude_code');
    session(dir, { sessionId: 'session-two' });
    expect(await start(dir)).not.toHaveProperty('claude_code');
    expect(rows(dir)).toHaveLength(2);
  }));

  test('a start outside Claude Code has no session', withDir(async (dir) => {
    session(dir);
    expect(await start(dir, undefined, { CLAUDE_CODE_SESSION_ID: '' })).toEqual({ hermitd: HERMITD });
  }));
});

function withDirArg(fn: (dir: string, arg: string) => Promise<void>) {
  return (arg: string) => withDir((dir: string) => fn(dir, arg))();
}
