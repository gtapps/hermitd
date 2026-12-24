import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { echoForm, normalizeCustomKey, normalizeItemKey } from '../scripts/lib/heartbeat-items';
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

test('fallback keys separate non-Latin text and keep every saved Latin key', () => {
  for (const [a, b] of [
    ['Проверить сервер 2', 'Оплатить счёт 2'], ['Проверить nginx', 'Перезапустить nginx'], ['서버 2 확인', '청구서 2 확인'],
    ['ตรวจ 2', 'จ่าย 2'], ['サーバー2', '請求書2'], ['server ๑', 'server ๒'], ['  - [1] 東京', '  - [2] 東京'],
  ]) {
    expect(normalizeCustomKey(a)).toMatch(/^custom:[a-z0-9]+-[0-9a-f]{8}$/);
    expect(normalizeCustomKey(a)).not.toBe(normalizeCustomKey(b));
  }
  expect(normalizeCustomKey('Проверить nginx [act]')).toBe(normalizeCustomKey('- Проверить nginx'));

  // Keys installed agents already hold, byte for byte.
  expect(Object.fromEntries(['Check server 2', 'Verificar cópias', 'Größe prüfen', 'Bán 2 cổ phiếu', '100 µg', '1ª cópia', 'Disk > 90%', 'Проверить']
    .map(text => [text, normalizeCustomKey(text)]))).toEqual({
    'Check server 2': 'custom:checkserver2', 'Verificar cópias': 'custom:verificarcpias', 'Größe prüfen': 'custom:greprfen',
    'Bán 2 cổ phiếu': 'custom:bn2cphiu', '100 µg': 'custom:100g', '1ª cópia': 'custom:1cpia', 'Disk > 90%': 'custom:disk90', 'Проверить': 'custom:-4d36b408',
  });
  expect(normalizeItemKey('- Проверить сервер 2')).toBe('checklist:2-c73bde83');
});

test('the echo form ignores backticks and arrow style only', () => {
  expect(echoForm('- [ ] Проверить `сервер` 2 → 3 [act]')).toBe(echoForm('[ ] Проверить сервер 2 -> 3 [act]'));
  for (const [a, b] of [['Проверить Файл', 'Проверить файл'], ['- [ ] Check disk', '- Check disk'], ['Check disk [act]', 'Check disk'], ['温度 > 零', '温度 < 零'], ["status = 'off'", 'status = off'], ['Disk above 8.5%', 'Disk above 85%'], ['Check backup.', 'Check backup']]) {
    expect(echoForm(a)).not.toBe(echoForm(b));
  }
});

test('a leading minus is not a bullet', () => {
  for (const line of ['15度以下', '15 degrees or below']) {
    expect(normalizeItemKey(`-${line}`)).not.toBe(normalizeItemKey(`- ${line}`));
    expect(normalizeItemKey(line)).toBe(normalizeItemKey(`- ${line}`));
  }
  expect(normalizeItemKey('- 15度以下')).toBe('checklist:15-a9aed1a4');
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
