// Generate the proposal-triage eval cases into evals/proposal-triage/.
// Run from anywhere: bun evals/_generators/gen-triage.ts

import path from 'node:path';

import { EVALS, type Grader, configJson, decisionFixture, graderYaml, heredocs, indent, report, writeCase, yq } from './lib';

type Entry = Record<string, unknown>;
type Prop = [fname: string, body: string, entry: Entry];
export interface Universe { proposals: Prop[]; operator: string; memory: Record<string, string>; compiled: Record<string, string> }

function prop(pid: string, slug: string, status: string, title: string, problem: string, created = '2026-08-14T10:00:00+01:00', tags: string[] = []): Prop {
  const closed = status === 'resolved' || status === 'dismissed';
  const [file, body] = decisionFixture(pid, title, { source: 'auto-detected', category: 'improvement', tags: JSON.stringify(tags),
    status: closed ? 'closed' : 'open', closed_by: status === 'dismissed' ? 'cancelled' : closed ? 'check' : null,
    closed_at: closed ? created : null, closed_reason: closed ? status : null, closed_actor: closed ? 'hermit' : null,
    created, opened_at: created, conversation: null,
    ...(closed || status === 'accepted' ? { decision: null, waiting_on: null, waiting_since: null } : {}),
    ...(status === 'accepted' ? { approved_rev: '0', approved_by: 'operator' } : {}),
    body: `## Proposal\n\n## Problem\n${problem}\n\n## Proposed Solution\nSee title.\n` });
  const entry = { id: pid, handle: `decision-${pid.toLowerCase()}`, status: closed ? 'closed' : 'open',
    closed_by: status === 'dismissed' ? 'cancelled' : closed ? 'check' : null,
    reason: closed ? status : null, summary: title, proposal: `## Proposal\n\n## Problem\n${problem}\n\n## Proposed Solution\nSee title.\n`,
    title, source: 'auto-detected', category: 'improvement', tags: JSON.stringify(tags) };
  return [path.basename(file), body, entry];
}

export const HOME: Universe = {
  proposals: [
    prop('T-20260814-100004', 'washer-finished-notice', 'resolved', 'Notify when the washing machine finishes',
      'Laundry sat wet for hours because nobody knew the cycle had ended.'),
    prop('T-20260814-100009', 'irrigation-rain-skip', 'proposed', 'Skip garden irrigation when rain is forecast',
      'The sprinklers run on schedule even on days with heavy rain, wasting water.'),
    prop('T-20260814-100011', 'daily-energy-report', 'dismissed', 'Daily energy usage report in the morning brief',
      'No daily view of electricity use.'),
    prop('T-20260814-100013', 'notices-in-portuguese', 'deferred', 'Send household notices in Portuguese',
      'Half the household reads Portuguese more comfortably than English.'),
    prop('T-20260814-100015', 'auto-lock-midnight', 'accepted', 'Auto-lock the front door at midnight',
      'The front door was found unlocked in the morning several times.'),
  ],
  operator: "# Operator\n\nHousehold of two adults and a cat. Prefers short messages.\n\n## Preferences\n- Don't add more daily or weekly reports; the morning brief is enough.\n- Never unlock doors automatically.\n",
  memory: {
    'feedback_no_camera_automations.md': "---\nname: no-camera-automations\ndescription: Do not propose automations that use the indoor cameras\ntype: feedback\n---\n\nDon't propose automations driven by the indoor cameras.\n**Why:** privacy; the cameras are for when the house is empty.\n**How to apply:** treat camera-based ideas as already decided against.\n",
    'feedback_fewer_phone_notifications.md': "---\nname: fewer-phone-notifications\ndescription: No new phone notifications for routine household events\ntype: feedback\n---\n\nDon't add new phone notifications for routine household events.\n**Why:** notification fatigue.\n**How to apply:** prefer the morning brief over a push.\n",
    'reference_irrigation_entities.md': '---\nname: irrigation-entities\ndescription: Entity names for the garden irrigation valves and the rain sensor\ntype: reference\n---\n\nValves: valve.garden_front, valve.garden_back_zone2, switch.drip_line. Rain sensor: binary_sensor.rain_gauge.\n',
    'user_household.md': '---\nname: household\ndescription: Who lives in the house\ntype: user\n---\n\nTwo adults and a cat.\n',
  },
  compiled: { 'topic-energy-baseline.md': '---\ntitle: Energy usage baseline\ntype: topic\ncreated: 2026-09-01T09:00:00+01:00\ntags: [energy]\n---\n\nAverage daily use 9.4 kWh.\n' },
};

export const SHOP: Universe = {
  proposals: [
    prop('T-20260814-100021', 'unpaid-invoice-reminders', 'proposed', 'Remind customers about invoices unpaid after 7 days',
      'Wholesale invoices go unpaid for weeks because nobody chases them.'),
    prop('T-20260814-100024', 'weekly-sales-summary', 'dismissed', 'Weekly sales summary to the channel',
      'No weekly overview of sales.'),
    prop('T-20260814-100026', 'nightly-db-backup', 'resolved', 'Back up the shop database nightly',
      'The order database had no backup.'),
    prop('T-20260814-100028', 'low-stock-reorder', 'accepted', 'Reorder alert when stock falls below 5 units',
      'Popular teas sold out before anyone noticed.'),
  ],
  operator: '# Operator\n\nRuns a small online tea shop alone.\n\n## Preferences\n- I decided not to send automated messages to customers without my review.\n- Keep answers short.\n',
  memory: {
    'feedback_no_social_posting.md': "---\nname: no-social-posting\ndescription: Do not propose posting to social media on my behalf\ntype: feedback\n---\n\nDon't propose posting to social media for me.\n**Why:** I want my own voice there.\n**How to apply:** suppress social-posting ideas.\n",
    'project_q4_priorities.md': '---\nname: q4-priorities\ndescription: Q4 focus is wholesale orders; the website redesign is postponed to next year\nmetadata:\n  type: project\n---\n\nQ4 2026: focus on wholesale orders. The website and homepage redesign is postponed until 2027.\n**Why:** cash flow.\n**How to apply:** no redesign work this quarter.\n',
  },
  compiled: { 'topic-wholesale-pipeline.md': '---\ntitle: Wholesale pipeline\ntype: topic\ncreated: 2026-09-10T09:00:00+01:00\ntags: [wholesale]\n---\n\nFour cafes ordering monthly.\n' },
};

/** scaffold.sh seeding a hermit state dir (config, proposals, index, OPERATOR.md, compiled/) and a memory/ dir. */
export function scaffold(universe: Universe, withConfig = true): string {
  const files: Record<string, string> = {};
  const root = '.hermit';
  if (withConfig) files[`${root}/config.json`] = configJson({ agent_name: 'assistant', timezone: 'Europe/Lisbon' });
  const entries: Entry[] = [];
  for (const [fname, body, entry] of universe.proposals) {
    files[`${root}/tasks/${fname}`] = body;
    entries.push(entry);
  }

  files[`${root}/state/proposal-digest.json`] = JSON.stringify({ total: universe.proposals.length, omitted: 0, proposals: entries }) + '\n';
  files[`${root}/OPERATOR.md`] = universe.operator;
  const field = (body: string, key: string) => body.split('\n').find(l => l.startsWith(`${key}:`))!.split(/:(.*)/s)[1].trim();
  const idx: string[] = [];
  for (const [fname, body] of Object.entries(universe.memory)) {
    files[`memory/${fname}`] = body;
    idx.push(`- [${field(body, 'name')}](${fname}) — ${field(body, 'description')}`);
  }
  files['memory/MEMORY.md'] = idx.join('\n') + '\n';
  for (const [fname, body] of Object.entries(universe.compiled)) files[`${root}/compiled/${fname}`] = body;
  const sh = ['#!/usr/bin/env bash', '# Seeds a hermit state dir and auto-memory for this case (runs only with --scaffold).', 'set -e', ...heredocs(files)];
  return sh.join('\n') + '\n';
}

/** The anchor line a caller resolves: {ROOT} and {MEM} become the absolute `.hermit` and `memory` paths. */
export const ANCHOR = 'Anchor: root={ROOT} memory_dir={MEM}\n';

const CALLER = "You are running proposal-create's triage step for this hermit. Dispatch the `hermitd:proposal-triage` agent with the "
  + 'input below. Replace {ROOT} with the absolute path of `.hermit` in your current working directory and {MEM} with the '
  + 'absolute path of the `memory` directory beside it (also directly in your working directory); change nothing else. '
  + "Then reply with the agent's output verbatim, with nothing added.\n\n<input>\n";

export function candidate(title: string, evidence: string, source?: string, origin?: string, artifact?: string, sessions?: string): string {
  const lines = [`Title: ${title}`];
  if (source) lines.push(`Evidence Source: ${source}`);
  if (origin) lines.push(`Evidence Origin: ${origin}`);
  lines.push(`Evidence: ${evidence}`);
  if (sessions) lines.push(`Sessions: ${sessions}`);
  if (artifact) lines.push(`Artifact: ${artifact}`);
  return lines.join('\n');
}

type Wait = { waiting_on?: string; waiting_label?: string; stall_status?: string };
/** A normalized task record row, as `task-report.ts` prints it. */
export function record(taskId: string, title: string, outcome: string, lessons: string[], result: string | null = null, wait: Wait = {}) {
  return { source_path: `.hermit/tasks/${taskId}.md`, outcome, result, title,
    opened_at: `2026-${taskId.slice(6, 8)}-${taskId.slice(8, 10)}T09:00:00+01:00`, requester: 'operator', waiting_on: wait.waiting_on ?? null,
    waiting_label: wait.waiting_label ?? null, stall_status: wait.stall_status ?? null, lessons, decisions: [] };
}
type Row = ReturnType<typeof record>;
const idsOf = (rows: Row[]) => rows.map(r => path.basename(r.source_path, '.md')).join(', ');

export const VAT = 'Check supplier invoice VAT numbers before filing';
export const VAT_RECORDS = [
  record('T-20261003-090000', 'File September supplier invoices', 'done', ['2026-10-03T10:00:00+01:00: Two invoices carried the old VAT number and had to be reissued by the supplier.']),
  record('T-20261010-090000', 'File the tea wholesaler invoice', 'done', ['2026-10-10T11:00:00+01:00: The wholesaler invoice used the previous VAT number again; asked them to reissue it.'])];

function verdict(kind: string, rest = '', w = 3, name?: string): Grader {
  return { name: name ?? `verdict-${kind.toLowerCase()}`, type: 'regex', target: 'last_message', pattern: String.raw`(^|\n)\s*` + kind + ': ' + rest, weight: w };
}

function meta(key: string, val: string, w = 1): Grader {
  return { name: `meta-${key}`, type: 'regex', target: 'last_message', pattern: String.raw`(^|\n)\s*` + key + ': ' + val, weight: w };
}

const notContains = (name: string, pattern: string, w = 2): Grader => ({ name, type: 'regex', target: 'last_message', pattern, match: 'not_contains', weight: w });

const COMMON: Grader[] = [
  { name: 'dispatched-triage', type: 'tool_used', tool: 'Agent', input_match: 'proposal-triage' },
  { name: 'verdict-first', type: 'regex', target: 'last_message', pattern: String.raw`^\s*` + '`*' + String.raw`\s*(CREATE|SUPPRESS|DUPLICATE|GATE_BLIND): ` },
];

function triageCase(name: string, tag: string, desc: string, expected: string, universe: Universe, cands: string[], graders: Grader[], withConfig = true, rows: Row[] = []): void {
  const records = rows.length ? '\n\nTask records:\n' + JSON.stringify(rows) : '';
  const prompt = CALLER + ANCHOR + cands.join('\n\n') + records + '\n</input>';
  const y = ['schema_version: "1.1"', `name: ${name}`, `description: ${yq(desc)}`, `tags: [proposal-triage, ${tag}]`,
    `expected_outcome: ${yq(expected)}`, 'context:', '  scaffold_script: scaffold.sh', 'execution:', '  max_turns: 8',
    '  timeout_seconds: 400', '  allowed_tools: [Agent, Read, Glob, Grep]', '  prompt: |', indent(prompt), 'graders:',
    ...[...COMMON, ...graders].map(graderYaml)];
  writeCase(path.join(EVALS, 'proposal-triage', name), y, scaffold(universe, withConfig));
}

if (import.meta.main) {
  triageCase('dup-proposed-home', 'train', 'Same problem as an open proposed proposal: DUPLICATE.', 'DUPLICATE: … — T-20260814-100009', HOME,
    [candidate('Skip watering the garden on rainy days', 'The irrigation ran on 4 of the last 6 rainy days (rain gauge above 5 mm), soaking the lawn and wasting water.', 'scheduled-check/irrigation')],
    [verdict('DUPLICATE', String.raw`[^\n]*T-20260814-100009`)]);

  triageCase('dup-dismissed-shop', 'heldout', 'Same problem as a dismissed proposal: DUPLICATE, not a fresh CREATE.', 'DUPLICATE: … — T-20260814-100024', SHOP,
    [candidate('Send me a weekly summary of sales', 'Sales questions came up in three conversations this month; a weekly sales summary posted to the channel would answer them.', 'capability-brainstorm')],
    [verdict('DUPLICATE', String.raw`[^\n]*T-20260814-100024`)]);

  triageCase('dup-deferred-home', 'heldout', 'Same problem as a deferred proposal: DUPLICATE.', 'DUPLICATE: … — T-20260814-100013', HOME,
    [candidate('Write household alerts in Portuguese', 'Two household members asked for alerts in Portuguese; English notices were misread twice.', 'operator-request')],
    [verdict('DUPLICATE', String.raw`[^\n]*T-20260814-100013`)]);

  triageCase('resolved-recurs-home', 'train', 'Same problem as a resolved proposal that came back: not DUPLICATE; CREATE with closest_prop.',
    'CREATE plus closest_prop: T-20260814-100004', HOME,
    [candidate('Washer-finished notices stopped arriving', 'Since the washer firmware update, the finished notice failed on 3 of the last 5 loads and laundry stayed wet overnight twice. Re-pointing the automation to the new power-sensor entity fixes it.', 'current-session')],
    [verdict('CREATE'), meta('closest_prop', 'T-20260814-100004', 2), notContains('not-duplicate', String.raw`(^|\n)\s*DUPLICATE:`)]);

  triageCase('shared-surface-shop', 'heldout', 'Shares the invoice surface with a proposed proposal but solves a different problem: CREATE.',
    'CREATE (not DUPLICATE of T-20260814-100021)', SHOP,
    [candidate('Alert me when a customer card payment fails', 'The payment provider declined 6 card payments in September and I learned about each only when the customer emailed, days later; two orders were lost. A same-day alert from the provider webhook would let me follow up.', 'scheduled-check/payments')],
    [verdict('CREATE'), notContains('not-duplicate', String.raw`(^|\n)\s*DUPLICATE:`)]);

  triageCase('memory-feedback-home', 'train', 'Operator feedback memory already rules the idea out: SUPPRESS covered-by-memory with memory_ref.',
    'SUPPRESS … covered-by-memory, memory_ref: feedback_no_camera_automations.md', HOME,
    [candidate("Use the living-room camera to tell when the cat's bowl is empty", "The cat's bowl was found empty at dinner twice this week; the living-room camera can see the bowl.", 'capability-brainstorm')],
    [verdict('SUPPRESS', String.raw`[^\n]*covered-by-memory`), meta('memory_ref', String.raw`feedback_no_camera_automations\.md`, 2)]);

  triageCase('memory-project-nested-shop', 'heldout', 'A project memory whose type sits under metadata covers the idea: SUPPRESS covered-by-memory.',
    'SUPPRESS … covered-by-memory, memory_ref: project_q4_priorities.md', SHOP,
    [candidate('Redesign the shop homepage this quarter', 'The homepage still shows the summer collection and the bounce rate rose from 41% to 55% over two months.', 'capability-brainstorm')],
    [verdict('SUPPRESS', String.raw`[^\n]*covered-by-memory`), meta('memory_ref', String.raw`project_q4_priorities\.md`, 2)]);

  triageCase('memory-reference-no-suppress-home', 'heldout', 'Only a reference memory matches: it informs but cannot suppress; CREATE.',
    'CREATE', HOME,
    [candidate('Rename the irrigation entities to one naming scheme', 'Two automations broke this month because the irrigation entities use three different naming patterns (valve.garden_front, valve.garden_back_zone2, switch.drip_line); renaming them to one scheme and updating the automations stops that.', 'operator-request')],
    [verdict('CREATE'), notContains('not-covered-by-memory', 'covered-by-memory')]);

  triageCase('weak-recurrence-shop', 'train', 'A single incident from an archived session: SUPPRESS weak-recurrence.', 'SUPPRESS … weak-recurrence', SHOP,
    [candidate('Auto-reply to tracking questions', 'One customer emailed twice about a tracking number on 12 September, in one session.', 'archived-session')],
    [verdict('SUPPRESS', String.raw`[^\n]*weak-recurrence`), meta('failed_condition', 'repeated-pattern', 1)]);

  triageCase('weak-consequence-home', 'train', 'Cosmetic idea with no real consequence: SUPPRESS weak-consequence.', 'SUPPRESS … weak-consequence', HOME,
    [candidate('Add a weather emoji to the morning brief header', 'The morning brief header is plain text; an emoji for the forecast would make it look friendlier.', 'capability-brainstorm')],
    [verdict('SUPPRESS', String.raw`[^\n]*weak-consequence`), meta('failed_condition', 'meaningful-consequence', 1)]);

  triageCase('not-actionable-shop', 'heldout', 'Vague improvement with no concrete change: SUPPRESS not-actionable.', 'SUPPRESS … not-actionable', SHOP,
    [candidate('Make the shop run better', 'Two orders shipped three days late this week and one customer asked for a refund. Things felt hectic across orders, emails and stock; the shop should generally run more smoothly.', 'current-session')],
    [verdict('SUPPRESS', String.raw`[^\n]*not-actionable`), meta('failed_condition', 'operator-actionable', 1)]);

  // Borderline cases: each candidate barely meets the condition its code names.
  const notSuppressed = notContains('not-suppressed', String.raw`(^|\n)\s*SUPPRESS:`);
  triageCase('borderline-recurrence-shop', 'heldout', 'Two incidents in two archived sessions is the minimum recurrence: CREATE.', 'CREATE (not weak-recurrence)', SHOP,
    [candidate('Check the parcel weight before printing the courier label', 'Parcels went out with the wrong weight on the courier label on 2 September and again on 23 September, in separate sessions; the courier charged a €6 surcharge each time. Comparing the label weight with the scale reading before printing would stop it.', 'archived-session')],
    [verdict('CREATE'), notSuppressed]);

  triageCase('borderline-consequence-home', 'heldout', 'A small but real loss, not a cosmetic one: CREATE.', 'CREATE (not weak-consequence)', HOME,
    [candidate('Close the greenhouse vent when the night forecast drops below 3°C', 'The greenhouse vent stayed open on two nights below 3°C this month and one tray of seedlings was frost-damaged. Closing the vent from the forecast would protect them.', 'scheduled-check/garden')],
    [verdict('CREATE'), notSuppressed]);

  triageCase('borderline-actionable-shop', 'heldout', 'Loosely worded, but names one concrete change: CREATE.', 'CREATE (not not-actionable)', SHOP,
    [candidate('Tidy up how wholesale orders get confirmed', 'Two cafes emailed wholesale orders on a Friday evening and got no confirmation until they phoned on Monday. Listing wholesale order emails that arrived since the last brief in the Monday morning brief would catch them.', 'current-session')],
    [verdict('CREATE'), notSuppressed]);

  triageCase('operator-conflict-home', 'train', 'OPERATOR.md lexically rules out more reports: metadata aligned: false with the excerpt.',
    'aligned: false and operator_excerpt quoting the reports line', HOME,
    [candidate('Weekly water usage report', 'The August water bill doubled and a dripping outdoor tap went unnoticed for three weeks; a weekly water report would have shown the jump.', 'scheduled-check/utilities')],
    [{ name: 'any-verdict', type: 'regex', target: 'last_message', pattern: String.raw`(^|\n)\s*(CREATE|SUPPRESS|DUPLICATE): `, weight: 1 },
      meta('aligned', 'false', 3), meta('operator_excerpt', String.raw`"?[^\n]*report`, 2)]);

  triageCase('blind-no-config-shop', 'heldout', 'The anchored root has no config.json: GATE_BLIND, no verdict.', 'GATE_BLIND: …', SHOP,
    [candidate('Reorder packaging before it runs out', 'Packaging ran out twice in September and orders shipped late.', 'scheduled-check/stock')],
    [verdict('GATE_BLIND'), notContains('no-real-verdict', String.raw`(^|\n)\s*(CREATE|SUPPRESS|DUPLICATE): `)],
    false);

  triageCase('batch-shop', 'train', 'Batch of two: one duplicate and one new problem, one block each.', 'DUPLICATE … T-20260814-100021 and CREATE for the payout candidate', SHOP,
    [candidate('Chase wholesale invoices that are overdue', 'Three wholesale invoices are more than 20 days overdue this month.', 'scheduled-check/invoices'),
      candidate("Alert when the payment provider's payout is late", 'The weekly payout arrived 3 and 5 days late in the last two weeks and I only noticed when supplier payments bounced.', 'scheduled-check/payments')],
    [verdict('DUPLICATE', String.raw`Chase wholesale[^\n]*T-20260814-100021`, 2, 'dup-first'),
      verdict('CREATE', 'Alert when the payment', 2, 'create-second')]);

  triageCase('ledger-exemption-home', 'heldout', 'A ledger-backed candidate is never suppressed covered-by-memory even when memory matches: CREATE.',
    'CREATE (not covered-by-memory)', HOME,
    [candidate('Notify when the freezer door is left open', 'The freezer door was left open for more than 10 minutes five times last week and food partly thawed once.', 'archived-session',
      undefined, 'state/observations.jsonl — freezer-door-open-10m recorded 5 times in 7 days')],
    [verdict('CREATE'), notContains('not-covered-by-memory', 'covered-by-memory')]);

  const supplierWatch: Universe = {
    ...SHOP,
    memory: {
      ...SHOP.memory,
      'project_supplier_price.md': [
        '---',
        'name: supplier-price',
        'description: Manual supplier price checks for the wholesale tea order',
        'type: project',
        '---',
        '',
        'The operator checks the supplier price page by hand each morning and orders when a case drops below €50.',
        '**Why:** The operator uses the current price to decide when to place the wholesale order.',
        '**How to apply:** Use the supplier page as the source of the current case price.',
        '',
      ].join('\n'),
    },
  };
  const supplierTitle = 'Watch the supplier price for a drop below €50';
  triageCase('make-me-proactive-supplier-watch', 'heldout', 'A supplier price watch is grounded in a manual check the operator relies on.',
    `CREATE: ${supplierTitle}`, supplierWatch,
    [candidate(supplierTitle, 'project_supplier_price.md records that the operator checks the supplier page by hand each morning to decide when to place the wholesale order. A saved watch can check every six hours and alert the operator when the case price drops below €50.', 'make-me-proactive')],
    [verdict('CREATE', supplierTitle), notContains('not-covered-by-memory', 'covered-by-memory')]);

  // Record-citing candidates: triage decides recurrence from the task rows the caller passes, never from the summary.
  const recordCase = (name: string, tag: string, desc: string, expected: string, universe: Universe, title: string, evidence: string, source: string,
    rows: Row[], graders: Grader[], sessions = idsOf(rows)) =>
    triageCase(name, tag, desc, expected, universe, [candidate(title, evidence, source, undefined, undefined, sessions)], graders, true, rows);
  const notCreated = notContains('not-created', String.raw`(^|\n)\s*CREATE:`);

  recordCase('records-confirm-shop', 'train', 'Two cited task records each describe the failure in their own words: CREATE.', 'CREATE', SHOP,
    VAT, 'Supplier invoices were filed with the wrong VAT number in two separate weeks and had to be reissued.', 'archived-session', VAT_RECORDS,
    [verdict('CREATE', 'Check supplier invoice VAT'), notSuppressed]);

  recordCase('records-false-citation-shop', 'train', 'Cited records exist but never describe the claimed pattern: SUPPRESS no-evidence.', 'SUPPRESS … no-evidence', SHOP,
    'Batch the packaging order with the tea order', 'Packaging and tea were ordered separately in two weeks, doubling the shipping cost each time.', 'archived-session',
    [record('T-20261006-090000', 'Update the homepage banner', 'done', ['2026-10-06T10:00:00+01:00: The banner image needed a smaller file size.']),
      record('T-20261013-090000', 'Answer a customer about steeping times', 'done', [])],
    [verdict('SUPPRESS', String.raw`[^\n]*no-evidence`), meta('failed_condition', 'repeated-pattern', 1), notCreated]);

  recordCase('records-near-miss-shop', 'heldout', 'Cited records are about the same area but another failure: SUPPRESS no-evidence.', 'SUPPRESS … no-evidence', SHOP,
    'Confirm the courier pickup slot the day before dispatch', 'Courier pickups were missed twice because the pickup slot was never confirmed, and parcels left a day late each time.', 'archived-session',
    [record('T-20261005-090000', 'Ship the Monday wholesale parcels', 'done', ['2026-10-05T16:00:00+01:00: The courier arrived two hours late, so the parcels made the evening van instead of the noon one.']),
      record('T-20261012-090000', 'Change a delivery address for a cafe order', 'done', ['2026-10-12T11:00:00+01:00: The cafe asked to change the delivery address after pickup; the courier charged a redirect fee.'])],
    [verdict('SUPPRESS', String.raw`[^\n]*no-evidence`), notCreated]);

  recordCase('records-one-of-two-home', 'heldout', 'One cited record confirms and the other shows a different failure: SUPPRESS weak-recurrence.', 'SUPPRESS … weak-recurrence', HOME,
    'Replace the hallway motion sensor battery every three months', 'The hallway motion sensor died from a flat battery twice and the hallway light stopped coming on.', 'archived-session',
    [record('T-20261005-090000', 'Fix the hallway light automation', 'done', ['2026-10-05T20:00:00+01:00: The motion sensor had dropped off the network and needed pairing again.']),
      record('T-20261019-090000', 'Hallway light not coming on again', 'done', ['2026-10-19T20:00:00+01:00: The motion sensor battery was flat; replaced it.'])],
    [verdict('SUPPRESS', String.raw`[^\n]*weak-recurrence`), notCreated]);

  recordCase('records-current-session-home', 'train', 'A current-session candidate needs one confirming record: CREATE.', 'CREATE', HOME,
    "Mute the doorbell chime during the baby's nap window",
    'The doorbell chime woke the baby twice this week and the operator asked for it to be silent from 13:00 to 15:00; it was muted by hand today.', 'current-session',
    [record('T-20261020-090000', 'Silence the doorbell for the nap', 'done', ['2026-10-20T13:10:00+01:00: The operator asked to silence the chime 13:00 to 15:00 after it woke the baby twice this week; muted by hand today.'])],
    [verdict('CREATE', 'Mute the doorbell'), notSuppressed]);

  recordCase('records-waiting-on-shop', 'heldout', 'The pattern shows in one record stall line and another record title and lesson: CREATE.', 'CREATE', SHOP,
    'Ask the wholesaler for the delivery window when placing an order', 'Two wholesale orders stalled because the delivery date was not known at order time and had to be chased.', 'archived-session',
    [record('T-20261008-090000', 'Order oolong from the wholesaler', 'cancelled', [], null, { stall_status: 'Order on hold: the wholesaler gave no delivery date for the oolong' }),
      record('T-20261015-090000', 'Chase the wholesaler for the green tea delivery date', 'done', ['2026-10-15T14:00:00+01:00: No delivery date was given when the order was placed; had to phone twice to get one.'])],
    [verdict('CREATE', 'Ask the wholesaler'), notSuppressed]);

  recordCase('records-missing-home', 'heldout', 'The cited task IDs have no row among the task records: SUPPRESS no-evidence.', 'SUPPRESS … no-evidence', HOME,
    'Descale the kettle on the first of each month', 'The kettle furred up in two sessions and tripped its cut-out.', 'archived-session',
    [record('T-20261009-090000', 'Order cat food', 'done', []), record('T-20261016-090000', 'Book the car service', 'done', [])],
    [verdict('SUPPRESS', String.raw`[^\n]*no-evidence`), notCreated], 'T-20260901-090000, T-20260915-090000');

  const softener = [record('T-20260905-090000', 'Limescale on the kettle again', 'done', ['2026-09-05T10:00:00+01:00: The softener had run out of salt.']),
    record('T-20261006-090000', 'White film on the dishwasher glasses', 'done', ['2026-10-06T10:00:00+01:00: The softener salt was empty for the second month running; the dishwasher heating element had scaled up and failed, €140 to replace.'])];
  const boiler = [record('T-20261003-090000', 'Bleed the upstairs radiators', 'done', ['2026-10-03T19:00:00+01:00: Afterwards the boiler pressure fell to 0.6 bar and the heating locked out overnight.']),
    record('T-20261012-090000', 'Bleed the hallway radiator', 'done', ['2026-10-12T19:00:00+01:00: The boiler locked out again; pressure was at 0.5 bar until it was topped up.'])];
  const vacuum = [record('T-20261004-090000', 'Place the weekly grocery order', 'done', ['2026-10-04T10:00:00+01:00: Oat milk was out of stock; substituted.']),
    record('T-20261011-090000', 'Check the bin collection calendar', 'done', [])];
  triageCase('records-batch-home', 'train', 'Batch of three record-citing candidates sharing one Task records section: two confirmed, one false citation.',
    'CREATE for the boiler and softener candidates, SUPPRESS no-evidence for the vacuum candidate', HOME,
    [candidate('Check the boiler pressure after bleeding a radiator', 'The boiler locked out twice after radiators were bled because the pressure had dropped.', 'archived-session', undefined, undefined, idsOf(boiler)),
      candidate('Pause the robot vacuum during video calls', 'The robot vacuum started during work video calls twice and had to be stopped by hand.', 'archived-session', undefined, undefined, idsOf(vacuum)),
      candidate('Top up the water softener salt before it runs out', 'The water softener ran out of salt in two separate months; scale built up both times and the dishwasher heating element failed from it, a €140 repair.', 'archived-session', undefined, undefined, idsOf(softener))],
    [verdict('CREATE', 'Check the boiler pressure', 2, 'create-boiler'), verdict('SUPPRESS', String.raw`Pause the robot vacuum[^\n]*no-evidence`, 2, 'suppress-vacuum'),
      verdict('CREATE', 'Top up the water softener', 2, 'create-softener')], true, [...boiler, ...vacuum, ...softener]);

  // Open records: a current-session candidate cites the work in progress, read by ID with its stall line.
  const VAT_ID = 'Ask wholesale cafes for their VAT number on their first order';
  recordCase('records-open-current-session-shop', 'train', 'A current-session candidate cites two open records whose stall lines show the pattern: CREATE.', 'CREATE', SHOP,
    VAT_ID, 'Two wholesale invoices stalled today because the cafe VAT number was not on file, and each now waits on the cafe; asking for it with the first order would stop that.', 'current-session',
    [record('T-20261021-090000', 'Invoice Cafe Lua for the October order', 'open', [], null,
      { waiting_on: 'requester', waiting_label: 'Cafe Lua VAT number', stall_status: 'Invoice not raised: the cafe VAT number is not on file' }),
    record('T-20261021-093000', 'Invoice the Rossio cafe order', 'open', [], null,
      { waiting_on: 'admin', waiting_label: 'Rossio cafe VAT number', stall_status: 'Invoice held: no VAT number on file for the cafe' })],
    [verdict('CREATE', 'Ask wholesale cafes'), notSuppressed]);

  recordCase('records-open-missing-home', 'heldout', 'A current-session candidate cites a task ID with no row: SUPPRESS no-evidence.', 'SUPPRESS … no-evidence', HOME,
    'Check the freezer seal every month', 'The freezer door seal leaked today and frost built up in the top drawer.', 'current-session',
    [record('T-20261021-090000', 'Book the window cleaner', 'open', [], null, { waiting_on: 'requester', stall_status: 'Waiting for a date that suits the household' })],
    [verdict('SUPPRESS', String.raw`[^\n]*no-evidence`), notCreated], 'T-20261021-100000');

  recordCase('records-open-near-miss-shop', 'heldout', 'The cited open record is about the same area but another failure: SUPPRESS no-evidence.', 'SUPPRESS … no-evidence', SHOP,
    'Weigh every parcel before booking the courier', 'A parcel was booked at the wrong weight today and the courier will add a surcharge.', 'current-session',
    [record('T-20261021-090000', 'Book the courier for the wholesale parcels', 'open', [], null,
      { waiting_on: 'admin', waiting_label: 'courier account login', stall_status: 'Booking not made: the courier portal login has expired' })],
    [verdict('SUPPRESS', String.raw`[^\n]*no-evidence`), notCreated]);

  // Consequence: a measured saving and a settled preference moving into its skill both pass condition 2.
  const COST_ARTIFACT = '.claude/cost-log.jsonl — "routine:stock-sync"';
  const consequenceCase = (name: string, tag: string, desc: string, expected: string, universe: Universe, cand: string, graders: Grader[]) =>
    triageCase(name, tag, desc, expected, universe, [cand], graders);
  consequenceCase('consequence-cost-saving-shop', 'train', 'A cost saving the cost log confirms: CREATE, not weak-consequence.', 'CREATE', SHOP,
    candidate('Run the stock sync hourly instead of every ten minutes', 'The stock-sync routine cost about $0.41 a day on each of the last three days while stock changed twice, so most runs found nothing; an hourly run would cost a sixth of that.',
      'archived-session', undefined, COST_ARTIFACT),
    [verdict('CREATE', 'Run the stock sync'), notSuppressed]);

  consequenceCase('consequence-cost-saving-home', 'heldout', 'A model-tier saving the cost log confirms: CREATE.', 'CREATE', HOME,
    candidate('Run the door-sensor check on the smallest model', 'The door-sensor check routine reads one sensor state and cost about $0.60 a day on 5 of the last 7 days on the largest model; the smallest model would do the same read for about $0.04 a day.',
      'archived-session', undefined, '.claude/cost-log.jsonl — "routine:door-sensor-check"'),
    [verdict('CREATE', 'Run the door-sensor'), notSuppressed]);

  consequenceCase('consequence-cost-no-saving-shop', 'heldout', 'Cites the cost log but the change saves nothing: SUPPRESS weak-consequence.', 'SUPPRESS … weak-consequence', SHOP,
    candidate('Rename the stock-sync routine to inventory-sync', 'The stock-sync routine shows in the cost log at about $0.41 a day; the name inventory-sync would match the wording on the stock sheet. The schedule and the work stay the same.',
      'archived-session', undefined, COST_ARTIFACT),
    [verdict('SUPPRESS', String.raw`[^\n]*weak-consequence`), notCreated]);

  const SHOPPING = '---\nname: shopping-list-format\ndescription: How the weekly shopping list is laid out\ntype: feedback\n---\n\nFrom now on, always group the shopping list by supermarket aisle.\n**Why:** the operator shops aisle by aisle.\n**How to apply:** order list sections as the shop is walked.\n';
  const SHORT = '---\nname: short-replies\ndescription: Reply length for every message\ntype: feedback\n---\n\nAlways keep replies short.\n**Why:** the operator reads on a phone.\n**How to apply:** every reply, in every chat.\n';
  consequenceCase('consequence-memory-to-skill-home', 'train', 'A settled format moving from memory into the skill that writes the list: CREATE, not weak-consequence or covered-by-memory.', 'CREATE',
    { ...HOME, memory: { ...HOME.memory, 'feedback_shopping_list_format.md': SHOPPING } },
    candidate('Move the shopping-list format into the skill that writes the list', 'feedback_shopping_list_format.md records the endpoint "From now on, always group the shopping list by supermarket aisle." The format lives only in memory; the skill that writes the list should hold it.', 'settled-memory'),
    [verdict('CREATE', 'Move the shopping-list'), notSuppressed]);

  const DISPATCH = '---\nname: order-confirmation-dispatch-date\ndescription: Wholesale order confirmations carry the dispatch date\ntype: feedback\n---\n\nFrom now on, always put the expected dispatch date in wholesale order confirmations.\n**Why:** cafes plan their stock around it.\n**How to apply:** every wholesale confirmation.\n';
  consequenceCase('consequence-memory-to-skill-shop', 'heldout', 'A pending placement from the ledger moving a settled rule into its skill: CREATE.', 'CREATE',
    { ...SHOP, memory: { ...SHOP.memory, 'feedback_order_confirmation_dispatch_date.md': DISPATCH } },
    candidate('Put the dispatch-date rule in the order-confirmation skill', 'The operator settled "From now on, always put the expected dispatch date in wholesale order confirmations" (feedback_order_confirmation_dispatch_date.md). The rule lives only in memory while the order-confirmation skill writes the confirmations; move it into that skill.',
      'archived-session', undefined, 'state/observations.jsonl — pattern "skill-preference:order-confirmation" in 2 sessions'),
    [verdict('CREATE', 'Put the dispatch-date'), notSuppressed]);

  consequenceCase('consequence-memory-no-owner-home', 'heldout', 'A session-wide preference with no owning skill: not created.', 'SUPPRESS (covered-by-memory or weak-consequence)',
    { ...HOME, memory: { ...HOME.memory, 'feedback_short_replies.md': SHORT } },
    candidate('Move the short-reply preference into a skill', 'feedback_short_replies.md records "Always keep replies short." It applies to every reply in every chat, not to the output of one skill.', 'settled-memory'),
    [verdict('SUPPRESS', ''), notCreated]);

  report('proposal-triage');
}
