import { expect, test } from 'bun:test';
import { BROWSER_FLAGS, BROWSER_PINS } from '../scripts/lib/browser-pins';

test('the agent-browser flag table is classified for the pinned version', () => {
  const table = BROWSER_FLAGS.agent_version;
  const pinned = BROWSER_PINS.agent.version;
  if (table !== pinned) {
    throw new Error(`agent-browser flag table is classified for ${table} but browser-pins.ts pins ${pinned}. Classify the pinned version's flags in scripts/lib/browser-pins.ts and update agent_version before releasing.`);
  }
});

test('every key and flag has exactly one verdict, and unsafe settings name their browser.unsafe token', () => {
  const keys = BROWSER_FLAGS.settings.flatMap(setting => setting.key ? [setting.key] : []);
  const flags = BROWSER_FLAGS.settings.flatMap(setting => setting.flags);
  expect(new Set(keys).size).toBe(keys.length);
  expect(new Set(flags).size).toBe(flags.length);
  for (const setting of BROWSER_FLAGS.settings.filter(setting => setting.verdict === 'unsafe')) expect(setting.key).toBeString();
});
