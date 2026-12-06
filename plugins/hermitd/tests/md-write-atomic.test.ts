import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../scripts/lib/md-write';
import { withDir } from './helpers/workdir';

test('a failed rename onto a directory removes the temporary file', withDir((dir) => {
  const destination = path.join(dir, 'destination');
  fs.mkdirSync(destination);

  expect(() => writeFileAtomic(destination, 'new content')).toThrow();
  expect(fs.statSync(destination).isDirectory()).toBe(true);
  expect(fs.existsSync(`${destination}.${process.pid}.tmp`)).toBe(false);
}));

test('writes Buffer bytes without conversion', withDir((dir) => {
  const destination = path.join(dir, 'destination');
  const bytes = Buffer.from([0x00, 0x80, 0xff]);

  writeFileAtomic(destination, bytes, 0o600);

  expect(fs.readFileSync(destination)).toEqual(bytes);
  expect(fs.statSync(destination).mode & 0o777).toBe(0o600);
}));

test('cleans up a caller-supplied temporary path after a failed rename', withDir((dir) => {
  const destination = path.join(dir, 'destination');
  const temporary = path.join(dir, 'legacy.tmp');
  fs.mkdirSync(destination);

  expect(() => writeFileAtomic(destination, 'new content', undefined, { temporary })).toThrow();
  expect(fs.existsSync(temporary)).toBe(false);
}));

test('enforces a private mode when reusing an existing temporary file', withDir((dir) => {
  const destination = path.join(dir, 'destination');
  const temporary = path.join(dir, 'legacy.tmp');
  fs.writeFileSync(temporary, 'stale');
  fs.chmodSync(temporary, 0o644);

  writeFileAtomic(destination, 'new content', 0o600, { temporary, enforceMode: true });

  expect(fs.statSync(destination).mode & 0o777).toBe(0o600);
}));
