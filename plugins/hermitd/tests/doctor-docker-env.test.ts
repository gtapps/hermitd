import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { checkDockerEnv, resolvePaths } from '../scripts/doctor-check';
import { shortenedLines } from '../scripts/lib/docker-env';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-docker-env-');
afterAll(cleanup);

// Each `delivered` value is what a container got from Docker Compose v5.5.0 for that line.
describe('shortenedLines', () => {
  test.each([
    ['X="prefix$ABSENT"', 'prefix'],
    ['X=prefix${ABSENT}end', 'prefixend'],
    ['X=$ABSENT', ''],
    ['X=pa$$word', 'pa$word'],
    ['X="pa$$word"', 'pa$word'],
    ['X=a\\$b', 'a\\'],
    ['X=prefix#more$ABSENT', 'prefix#more'],
    ['X=x$ABSENT # note', 'x'],
    ['export X=y$ABSENT', 'y'],
    ['X=y$ABSENT\r', 'y'],
    ['X=y$ABSENT   # note', 'y'],
    ['X=y$constructor', 'y'],
    ['X="q\\"r$ABSENT"', 'q"r'],
    ['X="t\\tn\\nr\\r$ABSENT"', 't\tn\nr\r'],
    ['X="\\a\\b\\f\\v$ABSENT"', '\x07\b\f\v'],
    ['X=${ABSENT:-http://a.test}/p$ABSENT', 'http://a.test/p'],
    ['X="b\\\\$ABSENT"', 'b\\'],
    ['X="o\\q$ABSENT"', 'o\\q'],
    ['X=t\\t$ABSENT', 't\\t'],
  ])('reports %j', (line, delivered) => {
    expect(shortenedLines(`# made up\n${line}\n`, { X: delivered })).toEqual([2]);
  });

  test('reports a name that only the image defines, which Compose does not know', () => {
    expect(shortenedLines('X=a$FROM_IMAGE', { X: 'a', FROM_IMAGE: '/opt' })).toEqual([1]);
  });

  test('reads a default as Compose does when the name is empty or set', () => {
    expect(shortenedLines('B=\nX=${B-d}/$ABSENT', { B: '', X: '/' })).toEqual([2]);
    expect(shortenedLines('B=\nX=${B:-d}/$ABSENT', { B: '', X: 'd/' })).toEqual([2]);
    expect(shortenedLines('B=v\nX=${B:-d}/$ABSENT', { B: 'v', X: 'v/' })).toEqual([2]);
  });

  test('reads names with dots and dashes', () => {
    expect(shortenedLines('app.key=p$ABSENT', { 'app.key': 'p' })).toEqual([1]);
    expect(shortenedLines("X=p\nAPP-NOTES='\nX=p$OTHER\n'", { X: 'p', 'APP-NOTES': '\nX=p$OTHER\n' })).toEqual([]);
  });

  test('counts lines past a value that spans several', () => {
    expect(shortenedLines("Y='\nX=p$OTHER\n'\nX=q$ABSENT", { Y: '\nX=p$OTHER\n', X: 'q' })).toEqual([4]);
  });

  test.each([
    ['a literal value', "X='pa$$word$ABSENT'", { X: 'pa$$word$ABSENT' }],
    ['a defined name', 'B=host\nX=http://$B/', { B: 'host', X: 'http://host/' }],
    ['a name defined as empty', 'B=\nX=a$B', { B: '', X: 'a' }],
    ['a name defined on a later line', 'X=a$B\nB=1', { B: '1', X: 'a1' }],
    ['a name from the host shell', 'X=a$SHELL_NAME', { X: 'ahost' }],
    ['text inside a quoted value', "X=p\nY='\nX=p$OTHER\n'", { X: 'p', Y: '\nX=p$OTHER\n' }],
    ['an empty value before another line', 'X=\nB=a', { X: '', B: 'a' }],
    ['a default', 'X=${ABSENT:-ok}', { X: 'ok' }],
    ['a default next to a name from the host shell', 'X=${ABSENT:-ok}$SHELL_NAME', { X: 'okhost' }],
    ['an escaped dollar', 'X="a\\$b"', { X: 'a$b' }],
    ['an escaped dollar after an escaped backslash', 'X="d\\\\\\$b"', { X: 'd\\$b' }],
    ['GH_TOKEN, which the Compose file sets', 'GH_TOKEN=$SHELL_NAME', { GH_TOKEN: '' }],
    ['a value set somewhere else', 'X=a$ABSENT', { X: 'other' }],
    ['a name that was not delivered', 'X=a$ABSENT', {}],
    ['a line that a later one replaces', "X=a$ABSENT\nX='a'", { X: 'a' }],
    ['a lone dollar', 'X=5$', { X: '5$' }],
    ['text that is not an assignment', '$ABSENT\n=a$ABSENT\nX', { X: '' }],
  ] as [string, string, Record<string, string>][])('leaves out %s', (_, text, delivered) => {
    expect(shortenedLines(text, delivered)).toEqual([]);
  });
});

describe('docker-env', () => {
  function check(env: string | null, delivered: string | null, { container = true, pid1 = 'mnt:[1]' } = {}) {
    const dir = freshDir();
    if (env !== null) fs.writeFileSync(path.join(dir, '.env'), env);
    const proc = path.join(dir, 'proc');
    for (const [pid, mounts] of [['1', pid1], ['self', 'mnt:[1]']]) {
      fs.mkdirSync(path.join(proc, pid, 'ns'), { recursive: true });
      fs.symlinkSync(mounts, path.join(proc, pid, 'ns/mnt'));
    }
    if (delivered !== null) fs.writeFileSync(path.join(proc, '1/environ'), delivered);
    return checkDockerEnv(resolvePaths(path.join(dir, '.hermit'), path.resolve(import.meta.dir, '..')), { container, proc });
  }

  test('names the lines and never a name or part of a value', () => {
    const env = 'FIRSTNAME=alpha$MISSINGNAME\nOK=1\nSECONDNAME="beta$$gamma"\n';
    const row = check(env, 'FIRSTNAME=alpha\0OK=1\0SECONDNAME=beta$gamma\0');
    expect(row).toMatchObject({ id: 'docker-env', status: 'warn', detail: expect.stringContaining('lines 1, 3 of `.env` show,') });
    expect(JSON.stringify(row)).not.toMatch(/NAME|alpha|beta|gamma/);
    expect(check('A=x$MISSINGNAME\n', 'A=x\0').detail).toContain('line 1 of `.env` shows,');
  });

  test('a delivered value may contain = and line breaks', () => {
    expect(check('A=x=y$MISSINGNAME\n', 'B=1\n2\0A=x=y\0').status).toBe('warn');
  });

  test('is ok outside Docker, without a .env and with nothing lost', () => {
    expect(check('A=x$B\n', 'A=x\0', { container: false })).toMatchObject({ status: 'ok', detail: 'not running in Docker' });
    expect(check(null, '')).toMatchObject({ status: 'ok', detail: 'no `.env` file' });
    expect(check("A='x$B'\n", 'A=x$B\0')).toMatchObject({ status: 'ok', detail: expect.stringContaining('no value') });
  });

  test('says it could not check when the start environment is unreadable', () => {
    expect(check('A=x$B\n', null)).toMatchObject({ status: 'ok', detail: expect.stringContaining('could not check') });
  });

  test('says it could not check when PID 1 belongs to another container', () => {
    expect(check('A=x$B\n', 'OTHER=1\0', { pid1: 'mnt:[2]' })).toMatchObject({ status: 'ok', detail: expect.stringContaining('could not check') });
  });
});
