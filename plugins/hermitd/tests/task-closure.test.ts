import { it, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { taskFixture, taskLib } from './helpers/tasks';
import { runScript } from './helpers/run';

it('names rejected flags and accepted flags', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open();
    for (const token of ['--why', 'stray']) {
      const r = await f.run('cancel', [id, '--actor', 'discord:u1', token, 'x']);
      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ error: `invalid_flag:${token} (accepts --chat --user --actor --reason --reason-stdin)` });
    }
  } finally { f.cleanup(); }
});

for (const verb of ['cancel', 'close']) it(`${verb} reads a piped reason without the flag`, async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open();
    expect(await f.ok(verb, [id, ...(verb === 'close' ? ['--by', 'confirmed'] : []), '--actor', 'discord:u1'], 'Operator said it is done'))
      .toMatchObject({ closed_by: verb === 'close' ? 'confirmed' : 'cancelled' });
    const lib = await taskLib();
    expect(lib.decodeTask(f.text(id)).closed_reason).toContain('Operator said it is done');
  } finally { f.cleanup(); }
});

for (const verb of ['cancel', 'close']) it(`${verb} takes an inline --reason and reads no stdin`, async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open();
    const by = verb === 'close' ? ['--by', 'confirmed'] : [];
    expect(await f.ok(verb, [id, ...by, '--actor', 'discord:u1', '--reason', 'Gabriel: "Perfeito, fecha."'], 'piped text'))
      .toMatchObject({ closed_by: verb === 'close' ? 'confirmed' : 'cancelled' });
    const reason = (await taskLib()).decodeTask(f.text(id)).closed_reason;
    expect(reason).toContain('Gabriel: "Perfeito, fecha."');
    expect(reason).not.toContain('piped text');
  } finally { f.cleanup(); }
});

it('close refuses --reason together with --reason-stdin', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open();
    const r = await f.run('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--reason', 'a', '--reason-stdin'], 'b');
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'conflicting_reason' });
  } finally { f.cleanup(); }
});

for (const verb of ['cancel', 'close']) it(`${verb} refuses an empty reason with no flag passed`, async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open();
    const r = await f.run(verb, [id, ...(verb === 'close' ? ['--by', 'confirmed'] : []), '--actor', 'discord:u1']);
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'empty_reason' });
  } finally { f.cleanup(); }
});

it('confirmed names an absent revision and returns the current one', async () => { const f = taskFixture(); try { const { id } = await f.open(); await f.ok('block', [id, '--result-stdin'], 'Ready'); const r = await f.run('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--reason-stdin'], 'ok'); expect(r.exitCode).toBe(0); expect(JSON.parse(r.stdout)).toEqual({ status: 'refused', reason: 'result_rev_required', result_rev: 1 }); } finally { f.cleanup(); } });
for (const revision of ['0', 'abc']) it(`confirmed rejects a revision that does not match the record: ${revision}`, async () => { const f = taskFixture(); try { const { id } = await f.open(); await f.ok('block', [id, '--result-stdin'], 'Ready'); const r = await f.run('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--result-rev', revision, '--reason-stdin'], 'ok'); expect(r.exitCode).toBe(0); expect(JSON.parse(r.stdout)).toEqual({ status: 'refused', reason: 'stale_result' }); } finally { f.cleanup(); } });
it('confirms a record with no posted result', async () => { const f = taskFixture(); try { const { id } = await f.open(); await f.ok('block', [id, '--waiting-on', 'discord:u1', '--status-line', 'Waiting for purchase', '--next', 'Confirm purchase']); expect(await f.ok('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--reason-stdin'], 'I bought them myself')).toMatchObject({ closed_by: 'confirmed' }); const lib = await taskLib(); const record = lib.decodeTask(f.text(id)); expect(record.closed_by).toBe('confirmed'); expect(record.closed_reason).toContain('I bought them myself'); } finally { f.cleanup(); } });
it('confirmed rejects a stale revision after the definition of done cleared the result', async () => { const f = taskFixture(); try { const { id } = await f.open(); await f.ok('block', [id, '--result-stdin'], 'Ready'); await f.ok('note', [id, '--done', 'New definition', '--actor', 'discord:u1']); const r = await f.run('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--result-rev', '1', '--reason-stdin'], 'ok'); expect(r.exitCode).toBe(0); expect(JSON.parse(r.stdout)).toEqual({ status: 'refused', reason: 'stale_result' }); expect(await f.ok('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--result-rev', '2', '--reason-stdin'], 'I did it myself')).toMatchObject({ closed_by: 'confirmed' }); } finally { f.cleanup(); } });
it('confirmed requires a reason with no posted result', async () => { const f = taskFixture(); try { const { id } = await f.open(); const r = await f.run('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--reason-stdin']); expect(r.exitCode).toBe(1); expect(JSON.parse(r.stdout)).toEqual({ error: 'empty_reason' }); } finally { f.cleanup(); } });
it('confirmed honors a named approver with no posted result', async () => { const f = taskFixture(); try { const { id } = await f.open(['--approver', 'discord:u2']); const r = await f.run('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--reason-stdin'], 'I bought them myself'); expect(r.exitCode).toBe(0); expect(JSON.parse(r.stdout)).toEqual({ status: 'refused', reason: 'approver_required' }); } finally { f.cleanup(); } });
it('confirmed requires an actor', async () => { const f = taskFixture(); try { const { id } = await f.open(); await f.ok('block', [id, '--result-stdin'], 'Ready'); expect((await f.run('close', [id, '--by', 'confirmed', '--result-rev', '1'], 'ok')).exitCode).toBe(1); } finally { f.cleanup(); } });
it('honors named approver but otherwise permits shared human control', async () => { const f = taskFixture(); try { const { id } = await f.open(['--approver', 'discord:u2']); await f.ok('block', [id, '--result-stdin'], 'Ready'); expect((await f.run('close', [id, '--by', 'confirmed', '--actor', 'discord:u1', '--result-rev', '1', '--reason-stdin'], 'ok')).stdout).toContain('approver_required'); expect(await f.ok('close', [id, '--by', 'confirmed', '--actor', 'discord:u2', '--result-rev', '1', '--reason-stdin'], 'ok')).toMatchObject({ closed_by: 'confirmed' }); } finally { f.cleanup(); } });
for (const state of ['held', 'pending', 'broken']) it(`check requires a linked held claim: ${state}`, async () => { const f = taskFixture(); try { fs.writeFileSync(path.join(f.dir, 'state/hypotheses.jsonl'), JSON.stringify({ id: 'claim-1', state, claim: 'Outcome', created_at: new Date().toISOString() }) + '\n'); const { id } = await f.open(['--claim', 'claim-1']); const r = await f.run('close', [id, '--by', 'check', '--actor', 'hermit', '--claim', 'claim-1']); expect(r.exitCode).toBe(0); if (state !== 'held') expect(JSON.parse(r.stdout)).toEqual({ status: 'refused', reason: 'check_needs_evidence' }); } finally { f.cleanup(); } });
it('check finds a held claim beyond the ten most recently settled claims', async () => { const f = taskFixture(); try { const now = new Date().toISOString(); const rows = [{ id: 'claim-old', state: 'held', claim: 'Outcome', created_at: now }, ...Array.from({ length: 11 }, (_, i) => ({ id: `claim-${i}`, state: 'broken', claim: 'Other', created_at: now }))]; fs.writeFileSync(path.join(f.dir, 'state/hypotheses.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n'); const { id } = await f.open(['--claim', 'claim-old']); expect(await f.ok('close', [id, '--by', 'check', '--actor', 'hermit', '--claim', 'claim-old'])).toMatchObject({ closed_by: 'check' }); } finally { f.cleanup(); } });
it('duty evidence only closes its matching dedupe key', async () => { const f = taskFixture(); try { const { id } = await f.open(['--dedupe-key', 'duty:heartbeat:item']); expect((await f.run('close', [id, '--by', 'check', '--actor', 'duty:other'])).stdout).toContain('check_needs_evidence'); expect(await f.ok('close', [id, '--by', 'check', '--actor', 'duty:heartbeat'])).toMatchObject({ closed_by: 'check' }); } finally { f.cleanup(); } });
it('duty evidence closes its record while the duty question is still pending', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open(['--dedupe-key', 'duty:heartbeat:item']);
    await f.ok('block', [id, '--waiting-on', 'admin', '--status-line', 'Invoice overdue', '--next', 'Draft a reminder', '--option', 'yes', '--option', 'no']);
    expect((await f.run('close', [id, '--by', 'check', '--actor', 'duty:other'])).stdout).toContain('not_decider');
    expect((await f.run('close', [id, '--by', 'confirmed', '--actor', 'duty:heartbeat', '--reason-stdin'], 'paid')).stdout).toContain('not_decider');
    expect(await f.ok('close', [id, '--by', 'check', '--actor', 'duty:heartbeat'])).toMatchObject({ closed_by: 'check' });
  } finally { f.cleanup(); }
});
it('cancel requires reason and records actor', async () => { const f = taskFixture(); try { const { id } = await f.open(); expect((await f.run('cancel', [id, '--actor', 'discord:u2', '--reason-stdin'])).stdout).toContain('empty_reason'); await f.ok('cancel', [id, '--actor', 'discord:u2', '--reason-stdin'], 'No longer needed'); const lib = await taskLib(); expect(lib.decodeTask(f.text(id))).toMatchObject({ closed_by: 'cancelled', closed_actor: 'discord:u2', closed_reason: 'No longer needed' }); } finally { f.cleanup(); } });
for (const verb of ['close', 'cancel']) it(`replayed ${verb} leaves closed record unchanged`, async () => { const f = taskFixture(); try { const { id } = await f.open(); await f.ok('cancel', [id, '--actor', 'discord:u1', '--reason-stdin'], 'Stop'); const before = f.text(id); expect((await f.run(verb, [id, '--actor', 'discord:u1', ...(verb === 'close' ? ['--by', 'confirmed'] : ['--reason-stdin'])], 'Stop')).stdout).toContain('not_open'); expect(f.text(id)).toBe(before); } finally { f.cleanup(); } });
it('only close and cancel produce closed status across every verb', async () => { const f = taskFixture(); try { const { id } = await f.open(); const lib = await taskLib(); for (const [verb, args, input] of [['note', [id], 'Progress'], ['block', [id, '--result-stdin'], 'Ready'], ['list', [], ''], ['standup', [], '']] as [string, string[], string][]) { await f.ok(verb, args, input); expect(lib.decodeTask(f.text(id)).status).toBe('open'); } expect((await f.run('close', [id, '--by', 'auto', '--actor', 'hermit'])).stdout).toContain('invalid_closed_by:check|confirmed'); } finally { f.cleanup(); } });
it('passing check leaves an approver record open', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open(['--check', 'true', '--approver', 'discord:u2']);
    const lib = await taskLib();
    expect(lib.mutateTask(f.dir, 'check-result', id, { 'result-rev': '0', exit: '0', 'output-stdin': true }, 'proof')).toMatchObject({ closed_by: null });
    const record = lib.decodeTask(f.text(id));
    expect(record.status).toBe('open');
    expect(record.closed_by).toBeNull();
    expect(f.text(id)).toContain('check passed; approver confirmation still required');
    // The passed check is cleared, so the daily run stops re-executing it every wake.
    expect(record.check).toBeNull();
    expect((await f.ok('list', ['--with-check'])).rows).toEqual([]);
  } finally { f.cleanup(); }
});
it('check close with a held claim rejects a named approver', async () => {
  const f = taskFixture();
  try {
    fs.writeFileSync(path.join(f.dir, 'state/hypotheses.jsonl'), JSON.stringify({ id: 'claim-1', state: 'held', claim: 'Outcome', created_at: new Date().toISOString() }) + '\n');
    const { id } = await f.open(['--claim', 'claim-1', '--approver', 'discord:u2']);
    const r = await f.run('close', [id, '--by', 'check', '--actor', 'hermit', '--claim', 'claim-1']);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ status: 'refused', reason: 'approver_required' });
    const lib = await taskLib();
    expect(lib.decodeTask(f.text(id)).status).toBe('open');
  } finally { f.cleanup(); }
});
it('check close with duty evidence rejects a named approver', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open(['--dedupe-key', 'duty:heartbeat:item', '--approver', 'discord:u2']);
    expect((await f.run('close', [id, '--by', 'check', '--actor', 'duty:heartbeat'])).stdout).toContain('approver_required');
  } finally { f.cleanup(); }
});
it('check-result closes only on zero and refuses a closed record', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open(['--check', 'true']);
    const lib = await taskLib();
    const result = (exit: string, output: string) => lib.mutateTask(f.dir, 'check-result', id, { 'result-rev': '0', exit, 'output-stdin': true }, output);
    result('1', 'not yet');
    expect(lib.decodeTask(f.text(id)).closed_by).toBeNull();
    result('0', 'verified');
    expect(lib.decodeTask(f.text(id))).toMatchObject({ status: 'closed', closed_by: 'check', closed_reason: 'check:exit-0: verified', result: null });
    const closed = f.text(id);
    expect(() => result('0', 'again')).toThrow('stale_check');
    expect(f.text(id)).toBe(closed);
  } finally { f.cleanup(); }
});
it('check close keeps a posted result and leaves an empty output out of the reason', async () => {
  const f = taskFixture();
  try {
    const lib = await taskLib();
    const posted = (await f.open(['--check', 'true'])).id;
    await f.ok('block', [posted, '--result-stdin'], 'PR opened');
    lib.mutateTask(f.dir, 'check-result', posted, { 'result-rev': '1', exit: '0', 'output-stdin': true }, 'MERGED by ci');
    expect(lib.decodeTask(f.text(posted))).toMatchObject({ closed_by: 'check', result: 'PR opened', closed_reason: 'check:exit-0: MERGED by ci' });
    const silent = (await f.open(['--check', 'true'])).id;
    lib.mutateTask(f.dir, 'check-result', silent, { 'result-rev': '0', exit: '0', 'output-stdin': true }, '');
    expect(lib.decodeTask(f.text(silent))).toMatchObject({ closed_by: 'check', result: null, closed_reason: 'check:exit-0' });
    const long = (await f.open(['--check', 'true'])).id;
    lib.mutateTask(f.dir, 'check-result', long, { 'result-rev': '0', exit: '0', 'output-stdin': true }, 'x'.repeat(300));
    expect(lib.decodeTask(f.text(long)).closed_reason).toBe('check:exit-0: ' + 'x'.repeat(200));
    expect(f.text(long)).toContain('x'.repeat(300));
  } finally { f.cleanup(); }
});

it('mute-only notes on a closed record change only muted', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open();
    await f.ok('cancel', [id, '--actor', 'discord:u1', '--reason-stdin'], 'Stop');
    const lib = await taskLib();
    const before = lib.decodeTask(f.text(id));
    for (const muted of [true, false]) {
      await f.ok('note', [id, '--muted', String(muted), '--actor', 'discord:u1']);
      expect(lib.decodeTask(f.text(id))).toEqual({ ...before, muted });
    }
    for (const [args, input] of [
      [[], ''],
      [[], 'More work'],
      [['--due', '2026-12-01T00:00:00Z'], ''],
      [['--muted', 'true', '--owner', 'resident'], ''],
      [['--done', 'Changed'], ''],
      [['--clear-waiting'], ''],
    ] as [string[], string][]) {
      expect(await f.ok('note', [id, ...args], input)).toEqual({ status: 'refused', reason: 'not_open' });
      expect(lib.decodeTask(f.text(id))).toEqual(before);
    }
  } finally { f.cleanup(); }
});

// The heartbeat's unattended check close has no reason to pipe, so it must not wait on stdin.
it('check closure never reads stdin, so an open pipe does not hold it', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--dedupe-key', 'duty:heartbeat:item']);
    const r = await runScript('task.ts', { cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir }, args: ['close', f.dir, id, '--by', 'check', '--actor', 'duty:heartbeat'], openStdin: true });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ closed_by: 'check' });
  } finally { f.cleanup(); }
});
