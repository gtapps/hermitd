import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { persistConfig } from '../scripts/lib/config-write';
import { runScript } from './helpers/run';
import { freshDirFactory, hermit, withDir } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-config-write-');
afterAll(cleanup);

function fixture(hermitDir = freshDir()) {
  const before = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '../state-templates/config.json.template'), 'utf8'));
  const file = path.join(hermitDir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(before));
  return { hermitDir, before, file };
}

test('new errors refuse persistence and preserve bytes', () => {
  const { hermitDir, file } = fixture();
  const bytes = fs.readFileSync(file);
  const result = persistConfig({ hermitDir, mutate: config => ({ after: { ...config, remote: 'invalid' } }), actor: 'test' });
  expect(result.newErrors.length).toBeGreaterThan(0);
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.existsSync(path.join(hermitDir, 'state/settings-audit.jsonl'))).toBe(false);
});

test('kept errors pass and new warnings surface', () => {
  const { hermitDir, before, file } = fixture();
  before.remote = 'invalid';
  fs.writeFileSync(file, JSON.stringify(before));
  const result = persistConfig({
    hermitDir, mutate: config => ({ after: { ...config, settings_permissions: {} } }), actor: 'test',
  });
  expect(result.newErrors).toEqual([]);
  expect(result.keptErrors.length).toBeGreaterThan(0);
  expect(result.newWarnings.length).toBeGreaterThan(0);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...before, settings_permissions: {} });
});

test('explicit priorErrors revalidates an existing error', () => {
  const { hermitDir, before, file } = fixture();
  before.remote = 'invalid';
  fs.writeFileSync(file, JSON.stringify(before));
  const bytes = fs.readFileSync(file);
  const result = persistConfig({ hermitDir, mutate: config => ({ after: config, priorErrors: [] }), actor: 'test' });
  expect(result.newErrors).toContain('remote: expected boolean, got string');
  expect(result.keptErrors).toEqual([]);
  expect(fs.readFileSync(file)).toEqual(bytes);
});

test('an absent config records one creation row and does not forgive missing keys', () => {
  const { hermitDir, before, file } = fixture();
  fs.unlinkSync(file);
  expect(persistConfig({ hermitDir, mutate: () => ({ after: {} }), actor: 'test' }).newErrors.length).toBeGreaterThan(0);
  const result = persistConfig({ hermitDir, mutate: () => ({ after: before }), actor: 'test' });
  expect(result.newErrors).toEqual([]);
  const rows = fs.readFileSync(path.join(hermitDir, 'state/settings-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ actor: 'test', path: '*', new: 'config created' });
});

test('settings-edit racing finalize retains both updates', withDir(async cwd => {
  const { file } = fixture(hermit(cwd));
  const [settings, finalize] = await Promise.all([
    runScript('settings-edit.ts', { cwd, args: [file, 'set', 'language', 'pt'] }),
    runScript('evolve-finalize.ts', { cwd, args: ['.hermit', '--core=1.4.52'] }),
  ]);
  expect(settings.exitCode).toBe(0);
  expect(finalize.exitCode).toBe(0);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
    language: 'pt', _hermit_versions: { hermitd: '1.4.52' },
  });
  expect(fs.existsSync(file + '.lock')).toBe(false);
}));

test('no ordinary writer can add, change or drop the access record, directly or through its parent', () => {
  const record = { version: 1 };
  const { hermitDir, before, file } = fixture();
  before.chat_commands = { $access: record, issues: {} };
  fs.writeFileSync(file, JSON.stringify(before));
  const bytes = fs.readFileSync(file);
  for (const chat_commands of [{ issues: {} }, {}, [], null, { $access: { version: 2 }, issues: {} }]) {
    expect(() => persistConfig({ hermitDir, actor: 'test', mutate: config => ({ after: { ...config, chat_commands } }) })).toThrow('access_record_protected');
  }
  expect(() => persistConfig({ hermitDir, actor: 'test', mutate: config => { delete config.chat_commands; return { after: config }; } })).toThrow('access_record_protected');
  expect(fs.readFileSync(file)).toEqual(bytes);
  persistConfig({ hermitDir, actor: 'test', mutate: config => ({ after: { ...config, model: 'haiku' } }) });
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).chat_commands.$access).toEqual(record);
  const fresh = fixture(freshDir());
  expect(() => persistConfig({ hermitDir: fresh.hermitDir, actor: 'test', mutate: config => ({ after: { ...config, chat_commands: { $access: record } } }) })).toThrow('access_record_protected');
});
