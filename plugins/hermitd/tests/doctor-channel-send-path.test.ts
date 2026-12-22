import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir } from './helpers/workdir';
import { checkChannelSendPath, resolvePaths } from '../scripts/doctor-check';

test('only enabled channels without either kind of sender warn', () => {
  const wd = setupWorkdir();
  try {
    const dir = path.join(wd.dir, '.hermit');
    const check = (extra: object) => {
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ channels: {
        telegram: {}, discord: {}, project: { send_script: 'send.sh' },
        custom: { send_script: 'plugin:send.ts' }, off: { enabled: false }, ...extra,
      } }));
      return checkChannelSendPath(resolvePaths(dir, path.resolve(import.meta.dir, '..')));
    };
    expect(check({}).status).toBe('ok');
    const result = check({ alpha: {}, beta: {} });
    expect(result).toMatchObject({ id: 'channel-send-path', status: 'warn' });
    expect(result.detail).toContain('alpha, beta');
    expect(result.detail).toContain('script command output is dropped');
    expect(result.detail).toContain('channels.<name>.send_script');
    fs.writeFileSync(path.join(dir, 'config.json'), '{');
    expect(checkChannelSendPath(resolvePaths(dir, path.resolve(import.meta.dir, '..'))).status).toBe('ok');
  } finally { wd.cleanup(); }
});
