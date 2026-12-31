// A backup file that was changed, cut short, or made to harm (scripts/agent-file.ts). Both `verify` and
// `restore` refuse it and leave nothing behind. On macOS in CI this checks that system's `tar` too.

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agent, cleanup, type Agent } from './helpers/agent-file';

afterAll(cleanup);

/** Unpacks a made file, changes it, and packs it again. */
function tamper(a: Agent, file: string, change: (dir: string, manifest: any) => void, tarArgs = ['manifest.json', 'agent']): string {
  const dir = fs.mkdtempSync(path.join(a.base, 'tamper-'));
  expect(spawnSync('tar', ['-xzf', file, '-C', dir]).status).toBe(0);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  change(dir, manifest);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  const bad = path.join(a.base, `bad-${path.basename(dir)}.tar.gz`);
  expect(spawnSync('tar', ['-czf', bad, '-C', dir, ...tarArgs], { env: { ...process.env, COPYFILE_DISABLE: '1' } }).status).toBe(0);
  return bad;
}

describe('a file that is not as it was made', () => {
  const a = agent();
  a.write('a.txt', 'one');
  a.write('sub/b.txt', 'two');
  const { file } = a.create();
  const refused = (bad: string, error = 'damaged') => {
    const before = fs.readdirSync(a.base).sort();
    for (const args of [['backup', 'verify', bad], ['restore', bad, '--target', a.target]]) {
      const r = a.json(args, a.base);
      expect(r).toMatchObject({ code: 1, error });
      expect(r.next).toBeTruthy();
    }
    expect(fs.readdirSync(a.base).sort()).toEqual(before);
  };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');

  test('changed, missing, extra and repeated entries', () => {
    refused(tamper(a, file, dir => fs.writeFileSync(path.join(dir, 'agent/a.txt'), 'two')));
    refused(tamper(a, file, dir => fs.rmSync(path.join(dir, 'agent/a.txt'))));
    refused(tamper(a, file, dir => fs.writeFileSync(path.join(dir, 'agent/more.txt'), 'x')));
    refused(tamper(a, file, dir => fs.writeFileSync(path.join(dir, 'beside.txt'), 'x'), ['manifest.json', 'agent', 'beside.txt']));
    refused(tamper(a, file, () => {}, ['manifest.json', 'agent', 'agent/a.txt', 'agent/sub']));
  });

  test('links, hard links and pipes, before anything is unpacked', () => {
    const outside = path.join(a.base, 'outside');
    fs.mkdirSync(outside);
    refused(tamper(a, file, dir => {
      fs.rmSync(path.join(dir, 'agent/sub'), { recursive: true });
      fs.symlinkSync(outside, path.join(dir, 'agent/sub'));
    }));
    refused(tamper(a, file, dir => fs.linkSync(path.join(dir, 'agent/a.txt'), path.join(dir, 'agent/hard'))));
    refused(tamper(a, file, dir => { expect(spawnSync('mkfifo', [path.join(dir, 'agent/pipe')]).status).toBe(0); }));
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  /** One raw tar entry, for names that a tar program would not write. */
  const entry = (name: string, body: string) => {
    const head = Buffer.alloc(512);
    head.write(name, 0);
    head.write('0000644\0' + '0000000\0' + '0000000\0' + body.length.toString(8).padStart(11, '0') + '\0' + '00000000000\0', 100);
    head.write('        ', 148);
    head.write('0', 156);
    head.write('ustar\0' + '00', 257);
    head.write(head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    return Buffer.concat([head, Buffer.from(body.padEnd(Math.ceil(body.length / 512) * 512, '\0'))]);
  };
  test('`..` and absolute names write nothing outside', () => {
    const gone = path.join(a.base, 'escaped.txt');
    for (const name of ['../escaped.txt', '../../escaped.txt', 'agent/../../escaped.txt', gone]) {
      const bad = path.join(a.base, 'raw.tar.gz');
      fs.writeFileSync(bad, Bun.gzipSync(Buffer.concat([entry('manifest.json', '{}'), entry(name, 'x'), Buffer.alloc(1024)])));
      refused(bad);
      expect(fs.existsSync(gone)).toBe(false);
    }
  });

  test('a manifest with paths or links that would lead a write elsewhere', () => {
    const link = (rel: string, target = a.base) => (_: string, m: any) => { m.links.push({ path: rel, target }); };
    refused(tamper(a, file, link('../x')));
    refused(tamper(a, file, link('/tmp/x')));
    refused(tamper(a, file, link('sub/../x')));
    refused(tamper(a, file, link('a.txt')));
    refused(tamper(a, file, link('.hermit/state')));
    refused(tamper(a, file, link('.claude/settings.local.json')));
    refused(tamper(a, file, (_, m) => { m.links.push({ path: 'l', target: a.base }, { path: 'l/in', target: 'x' }); }));
    refused(tamper(a, file, (_, m) => { m.memory = { path: '../..', in_place: true, where: 'agent', dir: '/x' }; }));
    refused(tamper(a, file, (_, m) => { m.files = 'x'; }));
    refused(tamper(a, file, (_, m) => { m.memory = {}; }));
    refused(tamper(a, file, (_, m) => { m.memory = { path: '.hermit', in_place: false, where: 'default', dir: null }; }));
    refused(tamper(a, file, (dir, m) => {
      fs.rmSync(path.join(dir, 'agent/.hermit/config.json'));
      m.files = m.files.filter((e: any) => e.path !== '.hermit/config.json');
    }));
    refused(tamper(a, file, (_, m) => { m.format = 2; }), 'newer_format');
  });

  test('cut short, or no archive at all', () => {
    const bad = path.join(a.base, 'short.tar.gz');
    fs.writeFileSync(bad, fs.readFileSync(file).subarray(0, -100));
    refused(bad);
    fs.writeFileSync(bad, 'hello');
    refused(bad);
    refused(path.join(a.base, 'absent'), 'no_file');
  });

  test('an accent that the tar program wrote in its other form is still the same file', () => {
    const nfd = 'é.txt'.normalize('NFD');
    const moved = tamper(a, file, (dir, m) => {
      fs.writeFileSync(path.join(dir, 'agent/é.txt'.normalize('NFC')), 'x');
      m.files.push({ path: nfd, mode: 0o644, size: 1, sha256: sha('x') });
    });
    expect(a.json(['backup', 'verify', moved], a.base).code).toBe(0);
  });
});
