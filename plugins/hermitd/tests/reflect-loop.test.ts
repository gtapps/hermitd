// Regression: reflect-loop contract tests (bun test port of test-reflect-loop.sh) —
// tooling debrief, vital-signs, observations ledger, success-signal push,
// artifact-cited evidence, ephemerality exception. Guards pinned SKILL.md / agent
// phrases so future trims don't silently lose them; also unit-tests the related
// scripts (weekly-review.ts, prune-observations.ts — both CLI entry points with
// top-level execution, so they run as subprocesses).
//
// Usage: bun run test hermitd -- tests/reflect-loop.test.ts   (from the repo root)

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runScript, PLUGIN_ROOT } from './helpers/run';

const read = (...p: string[]) => fs.readFileSync(path.join(PLUGIN_ROOT, ...p), 'utf-8');

// reflect's candidate-processing detail lives in branches.md (the
// rare-branch procedures file); assert against the combined surface.
const reflect = read('skills', 'reflect', 'SKILL.md') + '\n' + read('skills', 'reflect', 'branches.md');
const reflectQuick = read('skills', 'reflect', 'quick.md');
const reflectRef = read('skills', 'reflect', 'reference.md');
const gateScript = read('scripts', 'lib', 'proposals', 'gate.ts');
const triage = read('agents', 'proposal-triage.md');
const hatch = read('skills', 'hatch', 'SKILL.md');
const proposalCreate = read('skills', 'proposal-create', 'SKILL.md');

const todayYmd = () => new Date().toISOString().slice(0, 10);

// ── item 2: weekly-review reflect vital-signs ───────────────────────────────

describe('weekly-review reflect vital-signs', () => {
  let workdir: string;
  let review: string;

  beforeAll(async () => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-reflect-'));
    const hermitDir = path.join(workdir, '.hermit');
    fs.mkdirSync(path.join(hermitDir, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(hermitDir, 'state'), { recursive: true });
    fs.mkdirSync(path.join(workdir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(hermitDir, 'config.json'), JSON.stringify({
      timezone: 'UTC',
      routines: [
        { id: 'hermitd:reflect', skill: 'hermitd:reflect', schedule: '0 12 * * *', enabled: true },
        { id: 'other', skill: 'hermitd:doctor', schedule: '0 12 * * *', enabled: true },
      ],
    }));

    const TODAY_TS = `${todayYmd()}T12:00:00Z`;
    const task = async (verb: string, args: string[], stdin = '') => {
      const result = await runScript('task.ts', {
        cwd: workdir, env: { AGENT_DIR: hermitDir }, args: [verb, hermitDir, ...args], stdin,
      });
      expect(result.exitCode).toBe(0);
      return JSON.parse(result.stdout);
    };
    fs.writeFileSync(path.join(hermitDir, 'state/routine-metrics.jsonl'), [
      { routine_id: 'hermitd:reflect', event: 'fired', ts: `${todayYmd()}T10:00:00Z` },
      { routine_id: 'hermitd:reflect', event: 'fired', ts: `${todayYmd()}T11:00:00Z` },
      { routine_id: 'hermitd:reflect', event: 'fired', ts: '2020-01-01T12:00:00Z' },
      { routine_id: 'hermitd:reflect', event: 'skipped-precheck', ts: TODAY_TS },
      { routine_id: 'other', event: 'fired', ts: TODAY_TS },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    for (const title of ['First work', 'Second work']) {
      const { id } = await task('open', ['--title', title, '--requester', 'operator', '--done', 'Verified']);
      await task('block', [id, '--result-stdin'], 'Complete');
      await task('close', [id, '--by', 'confirmed', '--actor', 'operator', '--result-rev', '1', '--reason-stdin'], 'Verified');
    }

    const { id: proposalId } = await task('open', ['--title', 'Reflect improvement', '--requester', 'agent', '--kind', 'proposal', '--source', 'auto-detected', '--done', 'Verified']);
    fs.writeFileSync(path.join(hermitDir, 'state', 'proposal-metrics.jsonl'), [
      { ts: TODAY_TS, type: 'created', proposal_id: proposalId, source: 'auto-detected' },
      { ts: TODAY_TS, type: 'responded', proposal_id: proposalId, action: 'accept' },
      { ts: TODAY_TS, type: 'created', proposal_id: 'unrelated', source: 'manual' },
      { ts: '2020-01-01T12:00:00Z', type: 'created', proposal_id: proposalId },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');

    fs.writeFileSync(path.join(workdir, '.claude', 'cost-log.jsonl'), `{"timestamp":"${TODAY_TS}","source":"routine:hermitd:reflect","estimated_cost_usd":0.50,"total_tokens":1000}
{"timestamp":"${TODAY_TS}","source":"session","estimated_cost_usd":2.00,"total_tokens":9000}
{"timestamp":"2020-01-01T12:00:00Z","source":"routine:hermitd:reflect","estimated_cost_usd":9.99,"total_tokens":1000}
`);

    await runScript('weekly-review.ts', { cwd: workdir, args: ['.hermit'] });
    const compiled = path.join(hermitDir, 'compiled');
    const file = fs.readdirSync(compiled).find((f) => /^review-weekly-.*\.md$/.test(f));
    review = fs.readFileSync(path.join(compiled, file!), 'utf-8');
  });

  afterAll(() => {
    try { fs.rmSync(workdir, { recursive: true, force: true }); } catch {}
  });

  test('weekly-review: reflect_runs counts only in-week fires of reflect routines', () => {
    expect(review).toContain('reflect_runs: 2');
    expect(review).toContain('reflect: 2 runs, 1 surfaced, 1 accepted, ~$0.50; obs:');
    expect(review).not.toContain('candidates');
    expect(review).not.toContain('suppressed:');
  });

  test('weekly-review: reflect_surfaced counts created events for reflect proposal records', () => {
    expect(review).toContain('reflect_surfaced: 1');
  });

  test('weekly-review: reflect_accepted counts accepted responses for reflect proposal records', () => {
    expect(review).toContain('reflect_accepted: 1');
  });

  test('weekly-review: reflect_cost_usd from routine:reflect sources in-week', () => {
    expect(review).toContain('reflect_cost_usd: 0.50');
  });

  test('weekly-review: record count includes both closed tasks', () => {
    expect(review).toContain('tasks_count: 2');
  });
});

// ── item 3: observations ledger ─────────────────────────────────────────────

describe('observations ledger phrases', () => {
  test('reflect: ledger graduation step present', () => {
    expect(reflect).toContain('Observations ledger');
  });

  // The threshold, the unknown-session sentinel and the cursor are the verb's
  // (tests/observations-graduate.test.ts); the skill only has to call it.
  test('reflect: graduation runs through the observations verb', () => {
    expect(reflect).toContain('observations.ts graduate .hermit');
  });

  test('reflect: quick-mode deferrals append to ledger', () => {
    expect(reflectQuick).toContain('`observations-observe` (Commands) with arguments `quick-deferral`');
  });

  test('reflect: quick-mode run note carries suppressed suffix', () => {
    expect(reflectQuick).toContain('when suppress>0 add the `; suppressed:` suffix (§ Run note).');
  });

  // The row is written by reflect-precheck.ts, which computes the spike — the skill
  // is pinned to NOT re-recording it, rather than to a JSON fragment it no longer emits.
  test('reflect: cost spike recorded to ledger by the precheck, not restated here', () => {
    expect(reflect).toContain('cost-spike:<YYYY-MM-DD>');
    expect(reflect).toContain('the precheck already detected the spike and wrote the row');
  });

  test('reflect: sub-threshold outcomes append to ledger not memory', () => {
    expect(reflect).toContain('`reflect-noticed --origin=own-work`');
  });

  test('reflect: the citation gate verifies a cited artifact', () => {
    expect(reflect).toContain('`--gate citation --caller reflect`');
    expect(gateScript).toContain("'.claude/cost-log.jsonl'");
  });

  test('triage: covered-by-memory exemption for ledger graduates', () => {
    expect(triage).toContain('never suppressed `covered-by-memory`');
  });

  test('triage: covered-by-memory only from feedback/project memory types', () => {
    expect(triage).toContain('topic file whose type is `feedback` or `project` can trigger `covered-by-memory`');
    // Both frontmatter shapes occur in a real memory dir; pinning one would
    // make the eligible-type gate miss the other.
    expect(triage).toContain('top level in some files, nested under `metadata:` in others');
  });

  test('hatch: seeds observations.jsonl', () => {
    expect(hatch).toContain('state/observations.jsonl');
  });
});

describe('prune-observations.ts behavior', () => {
  let workdir: string;
  let ledger: string;
  let runStdout: string;
  let runExit: number;
  let after: string;

  beforeAll(async () => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prune-'));
    fs.mkdirSync(path.join(workdir, '.hermit', 'state'), { recursive: true });
    ledger = path.join(workdir, '.hermit', 'state', 'observations.jsonl');
    const FRESH_TS = `${todayYmd()}T12:00:00Z`;

    fs.writeFileSync(ledger, `{"ts":"${FRESH_TS}","pattern":"fresh-pattern","session_id":"S-010","source":"reflect"}
{"ts":"2020-01-01T00:00:00Z","pattern":"fresh-pattern","session_id":"S-001","source":"reflect"}
{"ts":"2020-01-01T00:00:00Z","pattern":"dead-pattern","session_id":"S-001","source":"reflect"}
not json at all
`);

    const r = await runScript('prune-observations.ts', {
      args: [path.join(workdir, '.hermit')],
    });
    runStdout = r.stdout;
    runExit = r.exitCode;
    after = fs.readFileSync(ledger, 'utf-8');
  });

  afterAll(() => {
    try { fs.rmSync(workdir, { recursive: true, force: true }); } catch {}
  });

  test('prune-observations: exits 0 and reports counts', () => {
    expect(runExit).toBe(0);
    expect(JSON.parse(runStdout)).toEqual({ pruned: 1, kept: 3 });
  });

  test('prune-observations: fresh entry kept', () => {
    expect(after).toContain('S-010');
  });

  test('prune-observations: stale entry of fresh pattern kept (recurrence history)', () => {
    expect(after).toContain('"pattern":"fresh-pattern","session_id":"S-001"');
  });

  test('prune-observations: fully stale pattern dropped', () => {
    expect(after).not.toContain('dead-pattern');
  });

  test('prune-observations: unparseable line preserved verbatim', () => {
    expect(after.split('\n')).toContain('not json at all');
  });

  test('prune-observations: missing file exits 0', async () => {
    const r = await runScript('prune-observations.ts', {
      args: [path.join(workdir, 'nonexistent-dir')],
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ pruned: 0, kept: 0 });
  });

  test('prune-observations: no args exits 1', async () => {
    const r = await runScript('prune-observations.ts');
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toBe('{"error":"usage"}\n');
  });

  // timestamp-format robustness: ledger ts is agent-written and not format-enforced,
  // so a fresh entry in +00:00-offset form (not Z) must still be parsed as fresh.
  test('prune-observations: +00:00-offset fresh entry parsed as fresh (kept)', async () => {
    const wd = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prune-'));
    try {
      fs.mkdirSync(path.join(wd, '.hermit', 'state'), { recursive: true });
      const l = path.join(wd, '.hermit', 'state', 'observations.jsonl');
      const OFFSET_TS = `${todayYmd()}T12:00:00+00:00`;
      fs.writeFileSync(l, `{"ts":"${OFFSET_TS}","pattern":"offset-fresh","session_id":"S-030","source":"reflect"}
{"ts":"2020-01-01T00:00:00+00:00","pattern":"offset-dead","session_id":"S-031","source":"reflect"}
`);
      const r = await runScript('prune-observations.ts', {
        args: [path.join(wd, '.hermit')],
      });
      expect(JSON.parse(r.stdout)).toEqual({ pruned: 1, kept: 1 });
      expect(fs.readFileSync(l, 'utf-8')).toContain('offset-fresh');
    } finally {
      try { fs.rmSync(wd, { recursive: true, force: true }); } catch {}
    }
  });
});

// ── item 4: success_signal push + same-area absence guard ───────────────────

describe('consent-first reflect routing', () => {
  test('proposal entry creates a task and apply closes by check or a result decision', () => {
    expect(proposalCreate).toContain('Triage-Verdict:');
    expect(proposalCreate).toContain('Triage-Recorded:');
    expect(reflect).toContain('as `Triage-Recorded:`');
    expect(reflect).not.toContain('Triage-Verdict:');
    expect(proposalCreate).toContain('kind: proposal');
    const apply = read('skills', 'proposal-create', 'apply.md');
    expect(apply).toContain('task-check.ts');
    expect(apply).toContain('result decision');
  });
  test('reflection has no observation-based resolution flow', () => {
    expect(reflectRef).not.toContain('resolution_actions');
    expect(reflectRef).not.toContain('Resolution Check');
  });
});

// ── item 5: artifact-cited evidence path ────────────────────────────────────

describe('artifact-cited evidence path', () => {
  test('reflect: one agent gate, and no judge left in the skill or the agents folder', () => {
    expect(reflect + reflectQuick + reflectRef).not.toMatch(/judge/i);
    expect(reflect).toContain('It is the only agent gate.');
    expect(fs.existsSync(path.join(PLUGIN_ROOT, 'agents', 'reflection-judge.md'))).toBe(false);
  });

  test('triage: record-citing candidates are decided from the supplied task rows', () => {
    expect(triage).toContain('Task records:');
    expect(triage).toContain('`no-evidence`');
    expect(reflect).toContain('Task records:');
  });

  test('reflect: integrity rule keeps prose self-certification barred', () => {
    expect(reflect).toContain('must never write the pattern into the open task record');
  });

  test('reflect: integrity rule gains artifact-cited path', () => {
    expect(reflect).toContain('Artifact-cited (efficiency/cost-class only)');
  });

  test('reflect: three-condition rule covers artifact-cited recurrence', () => {
    expect(reflect).toContain('measured ≥2 times in a machine-written state file');
  });
});

describe('skill-output corrections', () => {
  test('channel-responder keeps a correction as a lesson and writes no observation row', () => {
    const responder = read('skills', 'channel-responder', 'SKILL.md') + '\n' + read('skills', 'channel-responder', 'reference.md');
    expect(responder).toContain('**Corrections stay lessons.**');
    expect(responder).not.toContain('observations-observe');
  });

  test('Component Health subject proposal-triage is not a candidate', () => {
    expect(reflect).toContain('The flag is audit-only');
    expect(reflect).toContain('to the run note and nothing else');
  });

  test('proposal apply: Skill Improvement reads no procedure brief', () => {
    const proposalAct = read('skills', 'proposal-create', 'apply.md');
    expect(proposalAct).not.toContain('Parse the `source_artifact:` line from the `## Skill Improvement` body');
    expect(proposalAct).not.toContain('read the brief');
  });
});

describe('procedure discovery moved to task close', () => {
  test('reflect no longer discovers procedures or carries an ephemerality exception', () => {
    expect(reflect).not.toContain('Ephemerality exception');
    expect(reflect).not.toContain('### Procedure capture');
    expect(reflect).toContain('skill-preference:*');
    expect(reflect).toContain('graduation_min_sessions');
  });

  test('learning-shape checks follow recurring requests and precede evidence integrity', () => {
    const branches = read('skills', 'reflect', 'branches.md');
    const requests = branches.indexOf('**Recurring operator requests');
    const shape = branches.indexOf('### Learning-shape check');
    const integrity = branches.indexOf('### Evidence integrity rule');
    expect(requests).toBeGreaterThan(-1);
    expect(shape).toBeGreaterThan(requests);
    expect(integrity).toBeGreaterThan(shape);
    for (const label of ['Mechanism', 'Missed trigger', 'Already covered', 'Decision change']) {
      expect(branches.slice(shape, integrity)).toContain(label);
    }
  });


});
