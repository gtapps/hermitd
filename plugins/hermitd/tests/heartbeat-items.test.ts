import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeCustomKey, normalizeItemKey } from '../scripts/lib/heartbeat-items';
import { runPinnedScript } from './helpers/run';
import { withDir } from './helpers/workdir';

test('heartbeat item verbs normalize, dedupe, remove one line and audit changes', withDir(async dir => {
  const state = path.join(dir, '.hermit');
  const heartbeat = path.join(state, 'HEARTBEAT.md');
  const original = '# Heartbeat Checklist\r\n\r\n- Check for announcements.\r\n';
  const item = '- [ ] Keep checking until the supplier price drops. [act]';
  const key = normalizeItemKey('- Keep checking until the supplier price drops.');
  expect(key).toMatch(/^checklist:/);
  fs.writeFileSync(heartbeat, original);

  const run = async (args: string[], stdin?: string) => {
    const result = await runPinnedScript('heartbeat.ts', state, args, { cwd: dir, stdin });
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout);
  };
  expect(await run(['item-key'], item + '\n')).toEqual({ key });
  expect(await run(['item-key'], '- [act]\n')).toEqual({ status: 'none', reason: 'no_key' });
  expect(await run(['add-item', '.hermit'], item + '\n')).toEqual({ status: 'added', key });
  expect(await run(['add-item', '.hermit'], '- Keep checking until the supplier price drops.\n')).toEqual({ status: 'none', reason: 'exists', key });
  expect(fs.readFileSync(heartbeat, 'utf8')).toBe(original + item + '\r\n');

  expect(await run(['remove-item', '.hermit', String(key)])).toEqual({ status: 'removed' });
  expect(await run(['remove-item', '.hermit', String(key)])).toEqual({ status: 'none', reason: 'not_found' });
  expect(fs.readFileSync(heartbeat, 'utf8')).toBe(original);
  const history = await runPinnedScript('settings-edit.ts', state, ['.hermit/config.json', 'history', 'HEARTBEAT.md'], { cwd: dir });
  expect(history.exitCode).toBe(0);
  const { rows } = JSON.parse(history.stdout);
  expect(rows).toHaveLength(2);
  expect(rows.map((row: { new: string }) => row.new.split(' ').slice(1).join(' ')).sort()).toEqual(['(3 lines)', '(4 lines)']);
}));

test('a checklist line with no a-z or 0-9 gets its own key; Latin keys stay as installed', () => {
  // Keys installed agents already hold in alert state, duty and stop-question records.
  expect(normalizeItemKey('- Backup older than a day [act]')).toBe('checklist:backupolderthanaday-fdfc15ad');
  expect(normalizeItemKey('- Verificar cópias')).toBe('checklist:verificarcpias-6d50ee1d');
  expect(normalizeCustomKey('- Backup older than a day [act]')).toBe('custom:backupolderthanadayact');
  expect(normalizeCustomKey('- [act]')).toBe('custom:act');
  expect(normalizeCustomKey('  - [1] 東京')).toBe('custom:1');
  expect(normalizeItemKey('- [act]')).toBeNull();

  const ja = ['- 在庫を確認する [act]', '- 請求書を確認する [act]'];
  const keys = ja.map(normalizeItemKey);
  expect(keys[0]).toMatch(/^checklist:-[0-9a-f]{8}$/);
  expect(keys[1]).toMatch(/^checklist:-[0-9a-f]{8}$/);
  expect(keys[0]).not.toBe(keys[1]);
  expect(normalizeItemKey('- 在庫を確認する')).toBe(keys[0]);
  const custom = ja.map(normalizeCustomKey);
  expect(custom[0]).toMatch(/^custom:-[0-9a-f]{8}$/);
  expect(custom[0]).not.toBe(custom[1]);
});

test('heartbeat item verbs address a line written in Cyrillic', withDir(async dir => {
  const state = path.join(dir, '.hermit');
  const heartbeat = path.join(state, 'HEARTBEAT.md');
  const original = '# Heartbeat Checklist\n\n- Check for announcements.\n';
  const item = '- Проверить резервные копии [act]';
  const key = normalizeItemKey(item);
  fs.writeFileSync(heartbeat, original);
  const run = async (args: string[], stdin?: string) => {
    const result = await runPinnedScript('heartbeat.ts', state, args, { cwd: dir, stdin });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout);
  };
  expect(await run(['item-key'], item + '\n')).toEqual({ key });
  expect(await run(['add-item', '.hermit'], item + '\n')).toEqual({ status: 'added', key });
  expect(fs.readFileSync(heartbeat, 'utf8')).toBe(original + item + '\n');
  expect(await run(['remove-item', '.hermit', String(key)])).toEqual({ status: 'removed' });
  expect(fs.readFileSync(heartbeat, 'utf8')).toBe(original);
}));
