// Every plugin's declared access script answers core's channel-access command, and the relay
// applies the change to its running sender list.

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAccessScript } from '../../plugins/hermitd/scripts/lib/plugin-access';
import { loadConfig } from '../../plugins/hermitd-relay/lib';

const PLUGINS = path.join(import.meta.dir, '../../plugins');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-script-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('access scripts', () => {
  test('a declared script is a file in its plugin', () => {
    const declared = fs.readdirSync(PLUGINS).flatMap(slug => {
      const meta = path.join(PLUGINS, slug, '.claude-plugin/hermit-meta.json');
      const file = fs.existsSync(meta) && JSON.parse(fs.readFileSync(meta, 'utf8')).channel?.access_script;
      return file ? [path.join(slug, file)] : [];
    });
    expect(declared).toContain('hermitd-relay/access.ts');
    for (const file of declared) expect(fs.statSync(path.join(PLUGINS, file)).isFile()).toBe(true);
  });

  test('the relay declares that it delivers permission prompts, in the form core reads', () => {
    expect(JSON.parse(fs.readFileSync(path.join(PLUGINS, 'hermitd-relay/.claude-plugin/hermit-meta.json'), 'utf8')).channel.permission_relay).toBe(true);
  });

  test('the relay script serves show, add and remove through core', () => {
    // Nothing listens on the port, so an add is refused and a removal still works.
    fs.writeFileSync(path.join(dir, 'secret'), 'x');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ allowed_users: ['1', '2'],
      feeders: [{ prefixes: ['chat:'], url: 'http://127.0.0.1:1', secret_file: 'secret' }] }));
    const running = loadConfig(dir)!.feeders[0];
    const run = (verb: 'show' | 'add' | 'remove', ids?: string[]) => runAccessScript(path.join(dir, '.hermit'), 'custom', { state_dir: dir },
      { root: path.join(PLUGINS, 'hermitd-relay'), file: 'access.ts' }, verb, 'chat:1', ids);
    expect(run('show')).toMatchObject({ allowed: ['1', '2'], reach: 'connection', can_approve: false, restart: false });
    expect(run('add', ['3'])).toMatchObject({ status: 'refused', reason: 'feeder_unreachable' });
    expect(run('remove', ['2'])).toMatchObject({ allowed: ['1'] });
    expect([...running.allowedUsers]).toEqual(['1']);
  });
});
