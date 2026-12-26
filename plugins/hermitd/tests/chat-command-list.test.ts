import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { upgraded } from './helpers/access';

test('the command list respects sender, channel, thread and disabled entries', () => {
  const wd = setupWorkdir();
  try {
    const dir = path.join(wd.dir, '.hermit');
    const runner = path.join(dir, 'bin/hermitd-run');
    fs.mkdirSync(path.dirname(runner), { recursive: true });
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'state-templates/bin/hermitd-run'), runner);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({
      channels: { sample: { plugin: 'example', allowed_users: ['owner', 'guest'] } },
      chat_commands: { issues: {}, status: { enabled: false }, doctor: { enabled: false },
        local: { allow: ['chat:sample:room~one'], description: 'Local work' } },
    })));
    const run = (user: string, plugin = 'example', chat = 'room') => {
      const proc = Bun.spawnSync(['bash', runner, 'chat-command-list', dir, '--plugin', plugin,
        ...(user ? ['--user', user] : []), ...(chat ? ['--chat', chat] : []), '--thread', 'one'],
      { cwd: wd.dir, env: { ...process.env, AGENT_DIR: dir, HERMIT_PLUGIN_ROOT: PLUGIN_ROOT } });
      expect(proc.exitCode).toBe(user && chat ? 0 : 1);
      return JSON.parse(proc.stdout.toString());
    };
    const owner = run('owner').commands;
    expect(owner).toContainEqual({ name: 'issues', description: 'issues' });
    const names = owner.map((c: any) => c.name);
    expect(names).toContain('model');
    for (const name of ['mcp', 'context', 'reload-plugins']) expect(owner).toContainEqual({ name, description: expect.any(String) });
    for (const name of ['status', 'doctor', 'checkup']) expect(names).not.toContain(name);
    const guest = run('guest', 'sample').commands;
    expect(guest).toContainEqual({ name: 'local', description: 'Local work' });
    expect(guest.some((c: any) => ['model', 'issues', 'mcp', 'context', 'reload-plugins'].includes(c.name))).toBe(false);
    expect(run('stranger')).toEqual({ commands: [] });
    expect(run('owner', 'missing')).toEqual({ status: 'none', reason: 'no_channel' });
    expect(run('').error).toBeTruthy();
    expect(run('owner', 'sample', '').error).toBeTruthy();
  } finally { wd.cleanup(); }
});
