// `proposal.ts gate <stateDir> …`: one gate verdict per call for a proposal or reflect
// candidate. It appends the metric event and returns a routing verdict.
// Usage: proposal.ts gate <hermit-state-dir> --gate triage --caller <caller>
//        [--evidence-source <value>] [--tags <json-array>] <<'HERMIT_GATE'
//        Title: <candidate title>
//        Verdict: <the triage agent's verdict line, verbatim>
//        HERMIT_GATE
//    or: proposal.ts gate <hermit-state-dir> --gate ledger --caller <caller> <<'HERMIT_GATE'
//        Title: <candidate title>
//        Pattern: <the graduated pattern label, verbatim>
//        HERMIT_GATE
//    or: proposal.ts gate <hermit-state-dir> --gate citation --caller <caller> <<'HERMIT_GATE'
//        Title: <candidate title>
//        Evidence Source: <the candidate's evidence source>
//        Sessions: <cited task ids, or none>
//        Artifact: <machine-written state file> — <text the file holds>
//        Quote: <memory topic filename> — <verbatim line>
//        HERMIT_GATE
// Output (stdout, one JSON line):
//   {"status":"create"}                       (triage)
//   {"status":"suppress","code":"<code>"}     (any gate)
//   {"status":"duplicate","id":"<PROP-ID>"}   (triage)
//   {"status":"accept"}                       (ledger, citation)
//   {"status":"gate_failed"}                  (any gate: unrecognized or empty input)
// Exit 0 for every verdict, gate_failed included.
//
// Fail-closed by design, the opposite stance from the fail-open *-precheck.ts
// scripts: an unrecognized verdict never proceeds. Every recognized verdict appends
// a row to state/proposal-metrics.jsonl: `triage-verdict` for the agent gate,
// `gate-verdict` for the two script gates. A failure appends `gate-failed` with the
// rejected line, capped at 200 chars, as `verdict`. Triage grammar:
// agents/proposal-triage.md § Output. A `SUPPRESS` or `DUPLICATE` line that dropped
// its `: <reason>` still routes, but a suppress code without the colon counts only
// when the grammar lists it, so a title's trailing words never read as a code.
//
// The script gates need no agent, because their inputs decide the answer:
// - ledger: a candidate built from `observations.ts graduate` is accepted only while
//   its exact pattern is still in the graduation set that verb prints, so the
//   operator's session threshold and the graduation cursor are re-checked by the
//   code that owns them.
// - citation: a candidate that cites task records passes (triage reads the records);
//   one that cites none needs a quoted memory line that exists (settled-memory) or a
//   machine-written state file holding the cited text at least twice.

import fs from 'node:fs';
import path from 'node:path';
import { appendJsonlLine } from '../append-jsonl';
import { utcISOStamp } from '../time';
import { emitJson, readStdin } from '../cli';
import { clip } from '../sanitize';
import { graduateObservations } from '../observations';
import { costLogPath, memoryDirFor } from '../cc-compat';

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
// line the gate cannot run without (an agent's verdict, the ledger pattern, the title).
const GATES: Record<string, { agent: string; field: string }> = {
  triage: { agent: 'proposal-triage', field: 'Verdict' },
  ledger: { agent: 'observations-ledger', field: 'Pattern' },
  citation: { agent: 'citation-check', field: 'Title' },
};

type ScriptVerdict = { status: 'accept' } | { status: 'suppress'; code: 'no-evidence' | 'no-sessions' };

// The machine-written state files a candidate may cite, by the spelling reflect uses.
const ARTIFACT_FILES: Record<string, (stateDir: string) => string> = {
  '.claude/cost-log.jsonl': stateDir => costLogPath(stateDir),
  'state/proposal-metrics.jsonl': stateDir => path.join(stateDir, 'state', 'proposal-metrics.jsonl'),
};

const unquote = (text: string) => text.trim().replace(/^(["'`])(.*)\1$/, '$2').trim();

function linesHolding(file: string, text: string): number {
  if (!text) return 0;
  try { return fs.readFileSync(file, 'utf-8').split('\n').filter(l => l.includes(text)).length; } catch { return 0; }
}

// Rows of a machine-written JSONL file where the cited text is a whole top-level string value
// (a routine id, a `source`), so a fragment such as `ts` never counts. `gate-failed` rows are
// left out: they carry a model-written title and verdict.
function artifactRows(file: string, text: string): number {
  if (!text) return 0;
  let content: string;
  try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }
  let rows = 0;
  for (const line of content.split('\n')) {
    if (!line.includes(text)) continue;
    let row: any;
    try { row = JSON.parse(line); } catch { continue; }
    if (row && typeof row === 'object' && row.type !== 'gate-failed' && Object.values(row).includes(text)) rows++;
  }
  return rows;
}

/** The citation gate: a `<file> — <text>` line is checked against the file it names. */
function checkCitation(stateDir: string, field: (name: string) => string): ScriptVerdict {
  const cited = (name: string) => {
    const m = field(name).match(/^(\S+)\s+—\s+(.+)$/);
    return m ? { file: m[1], text: unquote(m[2]) } : null;
  };
  if (field('Evidence Source') === 'settled-memory') {
    const quote = cited('Quote');
    const found = quote && path.basename(quote.file) === quote.file
      && linesHolding(path.join(memoryDirFor(path.dirname(stateDir)), quote.file), quote.text) > 0;
    return found ? { status: 'accept' } : { status: 'suppress', code: 'no-evidence' };
  }
  // Only a cited task ID hands the candidate to triage's record check; any other text checks the artifact.
  if (/\bT-\d{8}-\d{6}/.test(field('Sessions'))) return { status: 'accept' };
  const artifact = cited('Artifact');
  if (!artifact || !Object.hasOwn(ARTIFACT_FILES, artifact.file)) return { status: 'suppress', code: 'no-sessions' };
  // Two rows holding the cited text stand for recurrence: the same waste measured twice.
  return artifactRows(ARTIFACT_FILES[artifact.file](stateDir), artifact.text) >= 2
    ? { status: 'accept' } : { status: 'suppress', code: 'no-evidence' };
}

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
  // `[ \t]*`, not `\s*`: a blank header must stay blank, never take the next line's text.
  const field = (name: string) => input.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'm'))?.[1].trim() ?? '';
  const title = field('Title');
  const line = field(spec?.field ?? 'Verdict');

  const agent = spec?.agent ?? 'proposal-triage';
  const metricsFile = path.join(stateDir, 'state', 'proposal-metrics.jsonl');

  try { fs.mkdirSync(path.join(stateDir, 'state'), { recursive: true }); } catch { /* appendJsonlLine below reports the real failure */ }

  function failClosed(): never {
    appendJsonlLine(metricsFile, JSON.stringify({ ts: utcISOStamp(), type: 'gate-failed', agent, title, verdict: clip(line, 200) }));
    emitJson({ status: 'gate_failed' });
  }

  if (!spec || !line) failClosed();

  if (gate === 'ledger' || gate === 'citation') {
    const verdict: ScriptVerdict = gate === 'citation'
      ? checkCitation(stateDir, field)
      : graduateObservations(stateDir).some(c => c.pattern === line) ? { status: 'accept' } : { status: 'suppress', code: 'no-evidence' };
    // The row is telemetry for doctor's count: a failed write must not cost the caller its verdict.
    try {
      appendJsonlLine(metricsFile, JSON.stringify({ ts: utcISOStamp(), type: 'gate-verdict', gate, caller,
        ...(verdict.status === 'accept' ? { verdict: 'ACCEPT' } : { verdict: 'SUPPRESS', code: verdict.code }) }));
    } catch { /* fail-open */ }
    emitJson(verdict);
  }

  const create = line.match(/^CREATE:\s*.+$/);
  const suppress = line.match(/^SUPPRESS:\s*.+?—\s*((?:no-evidence|weak-recurrence|weak-consequence|not-actionable|covered-by-memory)(?![\w-])|[a-z-]+(?=:))/);
  const duplicate = line.match(/^DUPLICATE:\s*.+?—\s*((?:T-\d{8}-\d{6}(?:-[a-z0-9])?|PROP-[\w-]+))(?::|$)/);

  if (create) {
    appendJsonlLine(metricsFile, JSON.stringify({ ts: utcISOStamp(), type: 'triage-verdict', verdict: 'CREATE', caller, evidence_source: evidenceSource, tags }));
    emitJson({ status: 'create' });
  }
  if (suppress) {
    appendJsonlLine(metricsFile, JSON.stringify({ ts: utcISOStamp(), type: 'triage-verdict', verdict: 'SUPPRESS', code: suppress[1], caller, evidence_source: evidenceSource, tags }));
    emitJson({ status: 'suppress', code: suppress[1] });
  }
  if (duplicate) {
    appendJsonlLine(metricsFile, JSON.stringify({ ts: utcISOStamp(), type: 'triage-verdict', verdict: 'DUPLICATE', caller, evidence_source: evidenceSource, tags }));
    emitJson({ status: 'duplicate', id: duplicate[1] });
  }
  failClosed();
}
