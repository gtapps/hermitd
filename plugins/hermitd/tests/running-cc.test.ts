import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir, writeConfig } from './helpers/workdir';
import { runningClaudeVersion, sessionBehind } from '../scripts/lib/running-cc';
import { transcriptDirFor } from '../scripts/lib/cc-compat';
import { claudeCodeVerdict, upgradeStalled } from '../scripts/doctor-check';

const SESSION = '91bd22d0-265f-4b33-8750-e4b63e94482c';

/** A resident whose transcript was last written by `version`, under its own config dir. */
function resident(dir: string, versions: string[], runtime: Record<string, unknown> = {}): void {
  const configDir = path.join(dir, 'config');
  fs.writeFileSync(path.join(dir, '.hermit/state/runtime.json'),
    JSON.stringify({ version: 1, cc_session_id: SESSION, config_dir: configDir, ...runtime }));
  const tDir = transcriptDirFor(dir, configDir);
  fs.mkdirSync(tDir, { recursive: true });
  const lines = versions.map(version => JSON.stringify({ type: 'user', version }));
  lines.push(JSON.stringify({ type: 'queue-operation' }), 'not json');
  fs.writeFileSync(path.join(tDir, `${SESSION}.jsonl`), lines.join('\n') + '\n');
}

describe('runningClaudeVersion', () => {
  test('reads the newest version the session stamped on its transcript', () => {
    const wd = setupWorkdir();
    try {
      resident(wd.dir, ['2.1.335', '2.1.336']);
      expect(runningClaudeVersion(path.join(wd.dir, '.hermit'))).toBe('2.1.336');
    } finally { wd.cleanup(); }
  });

  test('null without a resident session, a transcript or a Claude Code executable', () => {
    const wd = setupWorkdir();
    try {
      expect(runningClaudeVersion(path.join(wd.dir, '.hermit'))).toBeNull();
      // This test process is bun, not Claude Code, so its executable does not count.
      fs.writeFileSync(path.join(wd.dir, '.hermit/state/runtime.json'),
        JSON.stringify({ cc_session_id: SESSION, config_dir: path.join(wd.dir, 'config'), session_pid: process.pid }));
      expect(runningClaudeVersion(path.join(wd.dir, '.hermit'))).toBeNull();
    } finally { wd.cleanup(); }
  });
});

describe('running-vs-disk comparison', () => {
  test('a session older than the Claude Code on disk is behind', () => {
    expect(sessionBehind('2.1.336', '2.1.337')).toBe(true);
    expect(sessionBehind('2.1.337', '2.1.337')).toBe(false);
    expect(sessionBehind('2.1.338', '2.1.337')).toBe(false);
    expect(sessionBehind(null, '2.1.337')).toBe(false);
    expect(sessionBehind('2.1.336', null)).toBe(false);
    expect(sessionBehind('unknown', '2.1.337')).toBe(false);
  });

  test('doctor warns on a session behind the disk and says to restart', () => {
    const behind = claudeCodeVerdict('2.1.336', '2.1.337');
    expect(behind.status).toBe('warn');
    expect(behind.detail).toContain('newer than the running session');
    expect(behind.detail).toContain('`hermitd restart`');
    expect(claudeCodeVerdict('2.1.337', '2.1.337').status).toBe('ok');
    expect(claudeCodeVerdict(null, '2.1.337').status).toBe('ok');
  });
});

describe('doctor stalled upgrade', () => {
  const now = Date.parse('2026-12-05T14:40:00Z');
  const entry = { claimed_at: '2026-12-05T14:01:28Z', claimer_version: '1.4.46', expect_version: '1.4.49' };
  test('an old claim by an older core copy is stalled', () => {
    expect(upgradeStalled(entry, now)).toBe(true);
  });
  test('a recent claim, or one the expected copy holds, is not', () => {
    expect(upgradeStalled({ ...entry, claimed_at: '2026-12-05T14:35:00Z' }, now)).toBe(false);
    expect(upgradeStalled({ ...entry, claimer_version: '1.4.49' }, now)).toBe(false);
    expect(upgradeStalled({ expect_version: '1.4.49' }, now)).toBe(false);
  });
});

describe('host update live verdict', () => {
  // `claude --version` answers for the copy on disk; the resident session still runs the older one.
  // A child process, so the stub `claude` on PATH is what the adapter's spawn finds.
  async function verdict(installed: string, floor: string) {
    const wd = setupWorkdir();
    try {
      writeConfig(wd.dir, { tmux_session_name: 'hermit-test' });
      resident(wd.dir, ['2.1.336']);
      const bin = path.join(wd.dir, '.stub');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "${installed} (Claude Code)"\n`, { mode: 0o755 });
      const script = path.join(wd.dir, 'verdict.ts');
      fs.writeFileSync(script, `import { hostTarget } from ${JSON.stringify(path.resolve(import.meta.dir, '../scripts/lib/update-target-host.ts'))};
process.stdout.write(await hostTarget(${JSON.stringify(wd.dir)}).liveVerdict(false, async () => ${JSON.stringify(floor)}));`);
      const proc = Bun.spawn({ cmd: [process.execPath, script], cwd: wd.dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'ignore' });
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      // The adapter prints its own line first; the verdict is the last one.
      return out.trim().split('\n').pop();
    } finally {
      wd.cleanup();
    }
  }

  test('a session older than the installed Claude Code restarts first, whatever the minimum', async () => {
    expect(await verdict('2.1.337', '2.1.300')).toBe('restart');
    expect(await verdict('2.1.337', '')).toBe('restart');
  });

  test('a current session reloads; an installed Claude Code below the minimum blocks', async () => {
    expect(await verdict('2.1.336', '2.1.300')).toBe('ok');
    expect(await verdict('2.1.336', '2.1.337')).toBe('block');
  });
});
