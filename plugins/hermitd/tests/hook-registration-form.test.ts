// Contract test: every hooks.json entry fleet-wide uses exec form or the bash -c escape hatch.
// (bun test port of test-hook-registration-form.sh — python3 JSON walk ported to JS)
//
// Guards against regressions to naked shell-form ${CLAUDE_PLUGIN_ROOT} interpolation.
//
// Usage: bun run test hermitd -- tests/hook-registration-form.test.ts   (from the repo root)

import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { hookArgs } from '../scripts/lib/isolated-bun';
import { MONOREPO_ROOT } from './helpers/run';

test('form contract: all hook entries are exec-form or bash -c', () => {
  const pluginsDir = path.join(MONOREPO_ROOT, 'plugins');
  const hookFiles = fs
    .readdirSync(pluginsDir)
    .map((slug) => path.join(pluginsDir, slug, 'hooks', 'hooks.json'))
    .filter((p) => fs.existsSync(p))
    .sort();

  const problems: string[] = [];
  let count = 0;

  for (const file of hookFiles) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf-8'));
    for (const [event, entries] of Object.entries(doc.hooks ?? {})) {
      for (const entry of entries as Array<{ hooks?: Array<Record<string, unknown>> }>) {
        for (const h of entry.hooks ?? []) {
          count++;
          const cmd = String(h.command ?? '');
          if ('args' in h) {
            if (cmd.includes(' ') || cmd.includes('$')) {
              problems.push(`${file} ${event}: exec-form command has shell chars: ${JSON.stringify(cmd)}`);
            }
            // One launch form for every plugin: no auto-install of missing imports, and no .env or
            // bunfig.toml from the working directory (lib/isolated-bun.ts). The plugin directory
            // refuses a hook script that carries a bun shebang.
            const args = h.args as string[];
            const prefix = '${CLAUDE_PLUGIN_ROOT}/';
            if (path.basename(cmd) === 'bun' || args.some((arg) => arg.endsWith('.ts'))) {
              const script = args.at(-1) ?? '';
              if (cmd !== 'bun' || JSON.stringify(args) !== JSON.stringify(hookArgs(script)) || !script.startsWith(prefix)) {
                problems.push(`${file} ${event}: bun hook must be command "bun" with args ${JSON.stringify(hookArgs(prefix + '<file>'))}: ${JSON.stringify([cmd, ...args])}`);
              } else {
                const target = path.join(path.dirname(path.dirname(file)), script.slice(prefix.length));
                if (!fs.existsSync(target)) {
                  problems.push(`${file} ${event}: hook script missing: ${target}`);
                } else if (fs.readFileSync(target, 'utf-8').startsWith('#!')) {
                  problems.push(`${file} ${event}: hook script has a shebang: ${target}`);
                }
              }
            }
          } else if (cmd.startsWith('bash -c ')) {
            // documented escape hatch for stdin/jq/pipes work; Bun runs only through the exec form above
            if (/\bbun\b/.test(cmd)) {
              problems.push(`${file} ${event}: bash -c hook runs bun, use command "bun" with --no-install: ${JSON.stringify(cmd)}`);
            }
          } else {
            problems.push(`${file} ${event}: naked shell form: ${JSON.stringify(cmd)}`);
          }
        }
      }
    }
  }

  expect(problems).toEqual([]);
  // Path-resolution guard: zero entries means the glob is broken, not that all is well.
  expect(count).toBeGreaterThan(0);
});
