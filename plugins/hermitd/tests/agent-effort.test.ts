// Each shipped agent's model and effort pin (evals/README.md § Effort by delegation site).
// A pin is what the agent runs at unless a dispatch passes its own effort or
// CLAUDE_CODE_EFFORT_LEVEL is set, so changing one here means re-running its evals.
// Agents a routine dispatches stay unpinned, so the routine's `effort` reaches them.

import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ROOT } from './helpers/run';
import { frontmatterBlock } from './helpers/skill-frontmatter';

const EXPECTED: Record<string, { model?: string; effort?: string }> = {
  'dream-analyzer': { model: 'haiku' },
  'dream-organizer': { model: 'haiku' },
  'evolve-runner': { model: 'sonnet', effort: 'medium' },
  'hermit-auditor': { effort: 'medium' },
  'proposal-triage': { model: 'haiku', effort: 'high' },
  'skill-eval-runner': { effort: 'medium' },
  'task-worker': { effort: 'medium' },
};

function frontmatter(file: string): { model?: string; effort?: string } {
  return (Bun.YAML.parse(frontmatterBlock(fs.readFileSync(file, 'utf8'))) ?? {}) as { model?: string; effort?: string };
}

test('every agent keeps its expected model and effort pin', () => {
  const dir = path.join(PLUGIN_ROOT, 'agents');
  const agents = fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort();
  expect(agents).toEqual(Object.keys(EXPECTED).sort());
  for (const name of agents) {
    const fm = frontmatter(path.join(dir, `${name}.md`));
    expect({ name, model: fm.model, effort: fm.effort }).toEqual({ name, model: EXPECTED[name].model, effort: EXPECTED[name].effort });
  }
});
