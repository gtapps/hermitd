// Contract tests for scripts/artifact-backend-guard.ts, the PreToolUse gate on
// claude.ai page writes for another artifacts.backend and for file delivery.
// Exercised as a subprocess (stdin in, exit code out), the same boundary
// Claude Code sees.
//
// Usage: bun run test hermitd -- tests/artifact-backend-guard.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { withDir, writeConfig } from './helpers/workdir';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const write = (p: string, content: string) => fs.writeFileSync(p, content);

function setBackend(dir: string, backend: string) {
  writeConfig(dir, { artifacts: { backend } });
}

const PUBLISH_PAYLOAD = { tool_name: 'Artifact', tool_input: { action: 'publish' } };

const run = (payload: object, dir: string, resident = '') =>
  runScript('artifact-backend-guard.ts', {
    stdin: JSON.stringify(payload),
    cwd: dir,
    env: { HERMIT_RESIDENT: resident },
  });

// How Claude Code 2.1.358 names each claude-artifacts server tool to a hook.
const WRITES = [
  ['Artifact', undefined], // the built-in tool, whose action defaults to publish
  ['Artifact', 'publish'], // publish_files, create_from_type, copy_file, copy_asset, upload_asset, declare_capabilities
  ['Artifact', 'delete'], // delete_artifact, delete_asset
  ['ArtifactData', 'set'], ['ArtifactData', 'update'], ['ArtifactData', 'delete'], // db_write, db_write_files
  ['ArtifactData', 'str_replace'], ['ArtifactData', 'batch'],
  ['ArtifactComments', 'reply'], ['ArtifactComments', 'resolve'],
] as const;
const READS = [
  ['Artifact', 'read'], ['Artifact', 'list'], ['ArtifactData', 'get'], ['ArtifactData', 'query'], ['ArtifactComments', 'read'],
] as const;

describe('artifact-backend-guard', () => {
  test('backend "claude" publish — allow', withDir(async (dir) => {
    setBackend(dir, 'claude');
    const r = await run(PUBLISH_PAYLOAD, dir);
    expect(r.exitCode).toBe(0);
  }));

  test('no config.json — fail-open, allow', withDir(async (dir) => {
    const r = await run(PUBLISH_PAYLOAD, dir);
    expect(r.exitCode).toBe(0);
  }));

  test('backend "dropartifact", action "publish" — deny, names the file to publish', withDir(async (dir) => {
    setBackend(dir, 'dropartifact');
    const r = await run(
      { tool_name: 'Artifact', tool_input: { action: 'publish', file_path: '/tmp/page.html' } },
      dir,
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain('dropartifact');
    expect(r.stderr).toContain('/tmp/page.html');
  }));

  test('backend "dropartifact", no action — deny, names backend and MCP tools', withDir(async (dir) => {
    setBackend(dir, 'dropartifact');
    const r = await run({ tool_name: 'Artifact', tool_input: {} }, dir);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain('dropartifact');
    expect(r.stderr).toContain('mcp__dropartifact__');
  }));

  test('backend "dropartifact", action "read" — allow', withDir(async (dir) => {
    setBackend(dir, 'dropartifact');
    const r = await run({ tool_name: 'Artifact', tool_input: { action: 'read' } }, dir);
    expect(r.exitCode).toBe(0);
  }));

  test('config.json is not JSON — fail-open, allow', withDir(async (dir) => {
    write(hermit(dir, 'config.json'), '{not json');
    const r = await run(PUBLISH_PAYLOAD, dir);
    expect(r.exitCode).toBe(0);
  }));

  test('tool_name "Read" with a dropartifact backend — allow', withDir(async (dir) => {
    setBackend(dir, 'dropartifact');
    const r = await run({ tool_name: 'Read', tool_input: { file_path: 'x.md' } }, dir);
    expect(r.exitCode).toBe(0);
  }));

  test('refuses every write and passes every read, by setting and session', withDir(async (dir) => {
    for (const [artifacts, resident, refused] of [
      [{ backend: 'my-host', delivery: 'link' }, '', true],
      [{ delivery: 'file' }, '1', true],
      [{ delivery: 'file' }, '', false], // a person's own session in the folder
      [{ delivery: 'link' }, '1', false],
      [{ delivery: 'file', dashboard: true }, '1', false],
      [{ publish_authorized: false, dashboard: true }, '1', true], // declined, not migrated yet
    ] as const) {
      writeConfig(dir, { artifacts });
      const codes = async (calls: readonly (readonly [string, string | undefined])[]) => new Set((await Promise.all(
        calls.map(([tool_name, action]) => run({ tool_name, tool_input: { action } }, dir, resident)))).map(r => r.exitCode));
      // The whole list once per outcome; a sample is enough for the other settings.
      const whole = resident === '1' && !('dashboard' in artifacts);
      expect(await codes(whole ? WRITES : WRITES.slice(0, 1))).toEqual(new Set([refused ? 2 : 0]));
      expect(await codes(whole ? READS : READS.slice(0, 1))).toEqual(new Set([0]));
    }
  }));

  test('the refusal sends a requested page where delivery says', withDir(async (dir) => {
    for (const [artifacts, expected] of [
      [{}, 'attached to the reply as a file'],
      [{ backend: 'my-host' }, 'attached to the reply as a file, not published'],
      [{ backend: 'my-host', dashboard: true }, 'attached to the reply as a file, not published'],
      [{ backend: 'my-host', delivery: 'link' }, 'published there too'],
    ] as const) {
      writeConfig(dir, { artifacts });
      const r = await run({ tool_name: 'Artifact', tool_input: { file_path: '/tmp/page.html' } }, dir, '1');
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain(expected);
      expect(r.stderr).toContain('/tmp/page.html');
    }
  }));
});
