import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript, PLUGIN_ROOT } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { sha256 } from '../scripts/lib/hash';

const TEMPLATES = path.join(PLUGIN_ROOT, 'state-templates');
const ISO_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}$/;

const { freshDir, cleanup } = freshDirFactory('hermit-scaffold-');
afterAll(cleanup);

async function scaffold(projectRoot: string, reinit = false) {
  const args = reinit ? [projectRoot, '--reinit=true'] : [projectRoot];
  const r = await runScript('hatch-scaffold.ts', { args });
  expect(r.exitCode).toBe(0);
  return JSON.parse(r.stdout);
}

describe('hatch-scaffold.ts', () => {
  test('fresh project: builds the full tree, stamps a live timestamp', async () => {
    const dir = freshDir();
    const hermit = path.join(dir, '.hermit');
    const out = await scaffold(dir);

    expect(out.operator_existed).toBe(false);

    // dirs
    for (const d of ['tasks', 'proposals', 'state', 'raw/.archive', 'compiled', 'bin']) {
      expect(fs.existsSync(path.join(hermit, d))).toBe(true);
    }
    expect(fs.existsSync(path.join(hermit, 'templates'))).toBe(false);
    expect(fs.existsSync(path.join(hermit, 'state', 'micro-proposals.json'))).toBe(false);
    // bin/ enumerated + executable
    const binNames = fs.readdirSync(path.join(TEMPLATES, 'bin'));
    expect(binNames.length).toBeGreaterThan(0);
    for (const name of binNames) {
      const dest = path.join(hermit, 'bin', name);
      expect(fs.existsSync(dest)).toBe(true);
      expect(fs.statSync(dest).mode & 0o111).toBeGreaterThan(0);
    }
    // operator-editable + state files
    for (const f of ['INSTRUCTIONS.md', 'HEARTBEAT.md', 'knowledge-schema.md']) {
      expect(fs.existsSync(path.join(hermit, f))).toBe(true);
    }
    expect(fs.existsSync(path.join(hermit, 'sessions'))).toBe(false);
    for (const f of [
      'alert-state.json', 'reflection-state.json',
      'routine-metrics.jsonl', 'proposal-metrics.jsonl', 'observations.jsonl',
      'update-history.jsonl', 'channel-replies.jsonl',
    ]) {
      expect(fs.existsSync(path.join(hermit, 'state', f))).toBe(true);
    }
    // live timestamp on reflection-state
    const rs = JSON.parse(fs.readFileSync(path.join(hermit, 'state', 'reflection-state.json'), 'utf8'));
    expect(rs.counters.since).toMatch(ISO_OFFSET);

    // never created
    expect(fs.existsSync(path.join(hermit, 'state', 'pending-close.json'))).toBe(false);
  });

  test('--reinit preserves operator/state artifacts, refreshes pristine files', async () => {
    const dir = freshDir();
    const hermit = path.join(dir, '.hermit');
    fs.mkdirSync(path.join(hermit, 'templates'), { recursive: true });
    fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
    fs.mkdirSync(path.join(hermit, 'sessions'), { recursive: true });

    // operator/state artifacts with custom content
    fs.writeFileSync(path.join(hermit, 'INSTRUCTIONS.md'), 'CUSTOM operator profile\n');
    fs.writeFileSync(path.join(hermit, 'state', 'micro-proposals.json'), '{"custom":true}');
    fs.writeFileSync(path.join(hermit, 'state', 'reflection-state.json'), '{"counters":{"since":"CUSTOM"}}');
    fs.writeFileSync(path.join(hermit, 'sessions', 'SHELL.md'), 'live session\n');
    // A retired template must be left untouched.
    fs.writeFileSync(path.join(hermit, 'templates', 'SHELL.md.template'), 'OLD STALE TEMPLATE\n');

    const out = await scaffold(dir, true);
    expect(out.operator_existed).toBe(true);

    // preserved
    expect(fs.readFileSync(path.join(hermit, 'INSTRUCTIONS.md'), 'utf8')).toBe('CUSTOM operator profile\n');
    expect(fs.readFileSync(path.join(hermit, 'state', 'micro-proposals.json'), 'utf8')).toBe('{"custom":true}');
    expect(JSON.parse(fs.readFileSync(path.join(hermit, 'state', 'reflection-state.json'), 'utf8')).counters.since).toBe('CUSTOM');
    expect(fs.readFileSync(path.join(hermit, 'sessions', 'SHELL.md'), 'utf8')).toBe('live session\n');

    // Retired operator copies remain frozen.
    const pristine = 'OLD STALE TEMPLATE\n';
    expect(fs.readFileSync(path.join(hermit, 'templates', 'SHELL.md.template'), 'utf8')).toBe(pristine);

    expect(fs.existsSync(path.join(hermit, 'state', 'pending-close.json'))).toBe(false);
  });

  test('seeds the bin/* baseline at the plugin version, keeping foreign keys', async () => {
    const dir = freshDir();
    const state = path.join(dir, '.hermit', 'state');
    fs.mkdirSync(state, { recursive: true });
    const foreign = { sha256: 'a'.repeat(64), plugin_version: '0.1.0' };
    fs.writeFileSync(path.join(state, 'template-manifest.json'), JSON.stringify({ version: 1, files: { 'addon/x': foreign } }));
    await scaffold(dir, true);

    const { version } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
    const files = JSON.parse(fs.readFileSync(path.join(state, 'template-manifest.json'), 'utf8')).files;
    expect(files['addon/x']).toEqual(foreign);
    const binNames = fs.readdirSync(path.join(TEMPLATES, 'bin'));
    expect(Object.keys(files).filter(k => k.startsWith('bin/')).sort()).toEqual(binNames.map(n => `bin/${n}`).sort());
    for (const name of binNames) {
      const src = fs.readFileSync(path.join(TEMPLATES, 'bin', name));
      expect(files[`bin/${name}`]).toEqual({ sha256: sha256(src), plugin_version: version });
      expect(fs.readFileSync(path.join(state, 'pristine', 'bin', name))).toEqual(src);
    }
  });

  test('a corrupt manifest refuses before anything is copied', async () => {
    const dir = freshDir();
    const hermit = path.join(dir, '.hermit');
    fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
    fs.writeFileSync(path.join(hermit, 'state', 'template-manifest.json'), '{');
    const r = await runScript('hatch-scaffold.ts', { args: [dir, '--reinit=true'] });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout).error).toStartWith('corrupt_manifest:');
    expect(fs.existsSync(path.join(hermit, 'bin'))).toBe(false);
    expect(fs.existsSync(path.join(hermit, 'INSTRUCTIONS.md'))).toBe(false);
  });
});
