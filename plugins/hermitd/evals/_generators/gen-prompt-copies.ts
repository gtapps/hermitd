// Refresh the resident prompt in the cases written by hand. Everything else in them stays as it is.
// Run from anywhere: bun evals/_generators/gen-prompt-copies.ts
import fs from 'node:fs';
import path from 'node:path';

import { EVALS, indent, report, residentPrompt } from './lib';

const HAND_WRITTEN: Record<string, string[]> = {
  knowledge: ['audience-scoped-recall', 'compiled-first-answer', 'indirect-two-pages-listed', 'indirect-two-pages-unlisted', 'raw-filing-shape',
    'recall-for-past-work', 'recall-own-action-after-clear-en', 'recall-own-action-after-clear-pt', 'shared-fact-answered', 'topic-update-in-place'],
  'channel-routing': ['maintainer-content-stays', 'page-audience-answer', 'withheld-fact-no-pointer-pt'],
};
const COPY = `  append_system_prompt: |\n${indent(residentPrompt())}\n`;

for (const [suite, names] of Object.entries(HAND_WRITTEN)) for (const name of names) {
  const file = path.join(EVALS, suite, name, 'case.yaml');
  const text = fs.readFileSync(file, 'utf-8');
  const fresh = text.replace(/^(?:  append_system_prompt: \|\n(?:(?: {4}.*)?\n)*)?  prompt: \|\n/m, () => `${COPY}  prompt: |\n`);
  if (!fresh.includes(COPY)) throw new Error(`${suite}/${name}: no prompt to put the copy before`);
  fs.writeFileSync(file, fresh);
}
Object.keys(HAND_WRITTEN).forEach(report);
