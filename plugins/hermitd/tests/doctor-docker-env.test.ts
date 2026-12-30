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
  ])('reports %j', (line, delivered) => {
    expect(shortenedLines(`# made up\n${line}\n`, { X: delivered })).toEqual([2]);
  });

  test.each([
    ['a literal value', "X='pa$$word$ABSENT'", { X: 'pa$$word$ABSENT' }],
    ['a defined name', 'B=host\nX=http://$B/', { B: 'host', X: 'http://host/' }],
    ['a name defined as empty', 'B=\nX=a$B', { B: '', X: 'a' }],
    ['a default', 'X=${ABSENT:-ok}', { X: 'ok' }],
    ['an escaped dollar', 'X="a\\$b"', { X: 'a$b' }],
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
  function check(env: string | null, delivered: string | null, container = true) {
    const dir = freshDir();
    if (env !== null) fs.writeFileSync(path.join(dir, '.env'), env);
    const environPath = path.join(dir, 'environ');
    if (delivered !== null) fs.writeFileSync(environPath, delivered);
    return checkDockerEnv(resolvePaths(path.join(dir, '.hermit'), path.resolve(import.meta.dir, '..')), { container, environPath });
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
    expect(check('A=x$B\n', 'A=x\0', false)).toMatchObject({ status: 'ok', detail: 'not running in Docker' });
    expect(check(null, '')).toMatchObject({ status: 'ok', detail: 'no `.env` file' });
    expect(check("A='x$B'\n", 'A=x$B\0')).toMatchObject({ status: 'ok', detail: expect.stringContaining('no value') });
  });

  test('says it could not check when the start environment is unreadable', () => {
    expect(check('A=x$B\n', null)).toMatchObject({ status: 'ok', detail: expect.stringContaining('could not check') });
  });
});
