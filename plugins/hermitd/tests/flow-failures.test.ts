import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { flowErrorCode, flowFailuresPath, readFlowFailures, recordFlowFailure } from '../scripts/lib/flow-failures';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('flow-failures-');
afterAll(cleanup);

function agent() {
  const root = freshDir();
  const flows = path.join(root, 'flows');
  fs.mkdirSync(path.join(flows, 'shop.example'), { recursive: true });
  fs.writeFileSync(path.join(flows, 'shop.example', 'prices.json'), '{"version":1}');
  return { dir: path.join(root, '.hermit'), flows };
}

test('reads rows in the window, counts malformed lines and treats a missing ledger as empty', () => {
  const { dir, flows } = agent();
  expect(readFlowFailures(dir, 0)).toEqual({ rows: [], malformed: 0 });
  recordFlowFailure(dir, 'prices', flows, '', "✗ drifted: flow 'prices' step 1");
  recordFlowFailure(dir, 'prices', flows, '', 'timed out');
  recordFlowFailure(dir, 'orders', flows, '', "✗ no saved flow named 'orders'.");
  fs.appendFileSync(flowFailuresPath(dir), [
    'not json',
    JSON.stringify({ ts: 'never', name: 'prices' }),
    JSON.stringify({ ts: new Date().toISOString(), name: '../escape' }),
    '',
  ].join('\n'));
  const read = readFlowFailures(dir, Date.now() - 60_000);
  expect(read.malformed).toBe(3);
  expect(read.rows.map(({ name, code }) => ({ name, code }))).toEqual([
    { name: 'prices', code: 'drifted' }, { name: 'prices', code: undefined }, { name: 'orders', code: 'missing' },
  ]);
  expect(readFlowFailures(dir, Date.now() + 60_000).rows).toEqual([]);
});

test('names that are not flow names are never recorded', () => {
  const { dir, flows } = agent();
  for (const name of [undefined, '', '-x', 'a/b', 'a\\b', 'x'.repeat(101)]) recordFlowFailure(dir, name, flows, '', '');
  expect(fs.existsSync(flowFailuresPath(dir))).toBe(false);
});

test('the code comes from agent-browser text or JSON output', () => {
  expect(flowErrorCode("✗ auth_expired: flow 'p' step 1 (http): HTTP 401", '')).toBe('auth_expired');
  expect(flowErrorCode('', '{"success":false,"data":null,"error":"drifted: flow \'p\' step 1","code":"drifted"}')).toBe('drifted');
  expect(flowErrorCode("✗ no saved flow named 'p'. Run `flow list`", '')).toBeUndefined();
});
