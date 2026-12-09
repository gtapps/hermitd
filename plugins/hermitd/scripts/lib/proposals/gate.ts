// `proposal.ts gate <stateDir> …` — parses one proposal/reflect gate-agent verdict
// line, appends the corresponding metric event, and returns a routing verdict.
// Usage: proposal.ts gate <hermit-state-dir> --gate <triage|judge> --caller <caller>
//        [--evidence-source <value>] [--tags <json-array>] <<'HERMIT_GATE'
//        Title: <candidate title>
//        Verdict: <the gate agent's verdict line, verbatim>
//        HERMIT_GATE
//    or: proposal.ts gate <hermit-state-dir> --gate ledger --caller <caller> <<'HERMIT_GATE'
//        Title: <candidate title>
//        Pattern: <the graduated pattern label, verbatim>
//        HERMIT_GATE
// Output (stdout, one JSON line):
//   {"status":"create"}                       (triage)
//   {"status":"suppress","code":"<code>"}     (triage, judge or ledger)
//   {"status":"duplicate","id":"<PROP-ID>"}   (triage)
//   {"status":"accept"}                       (judge, ledger)
//   {"status":"downgrade","tier":<N>}         (judge)
//   {"status":"gate_failed"}                  (any gate: unrecognized/empty verdict or pattern)
// Exit 0 for every verdict, gate_failed included.
//
// Fail-closed by design — the opposite stance from the fail-open *-precheck.ts
// scripts: an unrecognized verdict never proceeds. Recognized triage verdicts
// append a `triage-verdict` event to state/proposal-metrics.jsonl (matches the
// existing prose contract in proposal-create/SKILL.md and reflect/branches.md).
// Judge verdicts are not separately logged today — only a judge gate *failure*
// appends `gate-failed`; this script preserves that rather than introducing a
// new judge-verdict metric type. A `gate-failed` row carries the rejected line,
// capped at 200 chars, as `verdict`. Verdict grammars: agents/proposal-triage.md
// § Output, agents/reflection-judge.md § Verdicts. A `SUPPRESS` or `DUPLICATE`
// line that dropped its `: <reason>` still routes, but a suppress code without
// the colon counts only when the grammar lists it, so a title's trailing words
// never read as a code.
//
// The ledger gate needs no agent: a reflect candidate built from
// `observations.ts graduate` is accepted only while its exact pattern is still in
// the graduation set that verb prints, so the operator's session threshold and the
// graduation cursor are re-checked by the code that owns them.

import fs from 'node:fs';
import path from 'node:path';
import { appendJsonlLine } from '../append-jsonl';
import { utcISOStamp } from '../time';
import { emitJson, readStdin } from '../cli';
import { clip } from '../sanitize';
import { graduateObservations } from '../observations';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      out[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

// Per gate: who is named in a gate-failed row, and which stdin header carries the
// line the gate routes on (an agent's verdict, or the ledger pattern).
const GATES: Record<string, { agent: string; field: string }> = {
  triage: { agent: 'proposal-triage', field: 'Verdict' },
  judge: { agent: 'reflection-judge', field: 'Verdict' },
  ledger: { agent: 'observations-ledger', field: 'Pattern' },
};

export async function run(stateDir: string, args: string[]): Promise<void> {
  const flags = parseArgs(args);
  const gate = flags.gate;
  const spec = Object.hasOwn(GATES, gate ?? '') ? GATES[gate] : undefined;
  const caller = flags.caller ?? 'unknown';
  const evidenceSource = flags['evidence-source'] ?? 'archived-session';
  let tags: string[] = [];
  if (flags.tags) {
    try { tags = JSON.parse(flags.tags); } catch { tags = []; }
  }

  const input = await readStdin();
  const titleMatch = input.match(/^Title:\s*(.*)$/m);
  const lineMatch = input.match(new RegExp(`^${spec?.field ?? 'Verdict'}:\\s*(.*)$`, 'm'));
  const title = titleMatch ? titleMatch[1].trim() : '';
  const line = lineMatch ? lineMatch[1].trim() : '';

  const agent = spec?.agent ?? 'proposal-triage';

  try { fs.mkdirSync(path.join(stateDir, 'state'), { recursive: true }); } catch { /* appendJsonlLine below reports the real failure */ }

  function failClosed(): never {
    appendJsonlLine(
      path.join(stateDir, 'state', 'proposal-metrics.jsonl'),
      JSON.stringify({ ts: utcISOStamp(), type: 'gate-failed', agent, title, verdict: clip(line, 200) }),
    );
    emitJson({ status: 'gate_failed' });
  }

  if (!spec || !line) failClosed();

  if (gate === 'ledger') {
    const graduated = graduateObservations(stateDir).some(c => c.pattern === line);
    emitJson(graduated ? { status: 'accept' } : { status: 'suppress', code: 'no-evidence' });
  }

  const ledger = path.join(stateDir, 'state', 'proposal-metrics.jsonl');

  if (gate === 'triage') {
    const create = line.match(/^CREATE:\s*.+$/);
    const suppress = line.match(/^SUPPRESS:\s*.+?—\s*((?:weak-recurrence|weak-consequence|not-actionable|covered-by-memory)(?![\w-])|[a-z-]+(?=:))/);
    const duplicate = line.match(/^DUPLICATE:\s*.+?—\s*((?:T-\d{8}-\d{6}(?:-[a-z0-9])?|PROP-[\w-]+))(?::|$)/);

    if (create) {
      appendJsonlLine(ledger, JSON.stringify({ ts: utcISOStamp(), type: 'triage-verdict', verdict: 'CREATE', caller, evidence_source: evidenceSource, tags }));
      emitJson({ status: 'create' });
    }
    if (suppress) {
      appendJsonlLine(ledger, JSON.stringify({ ts: utcISOStamp(), type: 'triage-verdict', verdict: 'SUPPRESS', code: suppress[1], caller, evidence_source: evidenceSource, tags }));
      emitJson({ status: 'suppress', code: suppress[1] });
    }
    if (duplicate) {
      appendJsonlLine(ledger, JSON.stringify({ ts: utcISOStamp(), type: 'triage-verdict', verdict: 'DUPLICATE', caller, evidence_source: evidenceSource, tags }));
      emitJson({ status: 'duplicate', id: duplicate[1] });
    }
    failClosed();
  }

  // gate === 'judge'
  const accept = line.match(/^ACCEPT(?:\s*\([^)]+\))?:/);
  const downgrade = line.match(/^DOWNGRADE:(\d+)(?:\s*\([^)]+\))?:/);
  const suppress = line.match(/^SUPPRESS(?:\s*\([^)]+\))?:\s*.+?—\s*((?:no-evidence|no-sessions)(?![\w-])|[a-z-]+(?=:))/);

  if (accept) emitJson({ status: 'accept' });
  if (downgrade) emitJson({ status: 'downgrade', tier: Number(downgrade[1]) });
  if (suppress) emitJson({ status: 'suppress', code: suppress[1] });
  failClosed();
}
