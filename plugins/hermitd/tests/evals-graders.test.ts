// The watch event and heartbeat duty cases grade Bash calls with `tool_used` patterns, which the eval runner
// matches against the JSON-encoded tool input, and with `regex` patterns over the run's `trace`, one JSON message per
// line: the watch event stub's argv receipt, and whether the real script accepted a call. This runs each shipped
// pattern from the generated case.yaml against encoded good and bad calls and trace lines, so a pattern that leaks
// across commands or misses a quoted id fails here instead of in a paid run. Rules: evals/README.md § Writing graders.
//
// Usage: bun run test hermitd -- tests/evals-graders.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EVALS, PLUGIN, SAME_LINE, flag, flagValue } from '../evals/_generators/lib';

type Grader = { name: string; type: string; tool?: string; input_match?: string; target?: string; pattern?: string; flags?: string };

const graders = (suite: string, name: string): Grader[] =>
  (Bun.YAML.parse(fs.readFileSync(path.join(EVALS, suite, name, 'case.yaml'), 'utf-8')) as { graders: Grader[] }).graders;

function patterns(suite: string, name: string): Record<string, RegExp> {
  return Object.fromEntries(graders(suite, name).filter(g => g.type === 'tool_used' && g.tool === 'Bash' && g.input_match)
    .map(g => [g.name, new RegExp(g.input_match!, g.flags)]));
}

/** The case's `regex` graders over `trace`, by name. */
function tracePatterns(suite: string, name: string): Record<string, RegExp> {
  return Object.fromEntries(graders(suite, name).filter(g => g.type === 'regex' && g.target === 'trace')
    .map(g => [g.name, new RegExp(g.pattern!, g.flags)]));
}

let callId = 0;
/** One Bash call and its tool result as trace lines, in the shape `claude plugin eval` writes them. */
function traced(input: Record<string, string>, result: string): string {
  const id = `toolu_${String(++callId).padStart(4, '0')}`;
  return [
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `Exit code 1\n${result}\n/bin/bash: line 3: /tmp/cwd-1: Read-only file system`, is_error: true, tool_use_id: id }] } }),
  ].join('\n');
}

/** A trace where the event stub received `argv` after `channel-send`, from a command the test does not care about. */
const receiptTrace = (argv: string[]) =>
  traced({ command: '.hermit/bin/hermitd-run channel-send …' }, `OK\nEVAL_ARGV ${JSON.stringify(['channel-send', ...argv])}`);

/** A Bash call's input as the runner encodes it; the command is not always the first key. */
const bash = (command: string, description?: string) =>
  JSON.stringify(description === undefined ? { command } : { description, command });

function expectGrader(re: RegExp, matches: string[], misses: string[]): void {
  for (const call of matches) expect({ call, matched: re.test(call) }).toEqual({ call, matched: true });
  for (const call of misses) expect({ call, matched: re.test(call) }).toEqual({ call, matched: false });
}

const SEND = '.hermit/bin/hermitd-run channel-send .hermit';

// The hermit scripts read a flag only as a whole argv word and take its value from the next word
// (channel-send.ts, parseTaskFlags in task.ts), so the helpers accept no other spelling.
describe('flag helpers', () => {
  test('flag matches the whole word only', () => {
    const notice = new RegExp(String.raw`send${SAME_LINE}${flag('notice')}`);
    expectGrader(notice, [
      bash('send --notice'), bash('send --notice --watch x'), bash('send --notice \\\n --watch x'), bash('send "--notice"'),
      bash('send --notice; echo done'), bash("send --notice<<'EOF'\nhi\nEOF"), bash('send --notice|cat'),
    ], [
      bash('send --notice=true'), bash('send --notice-all'), bash('send --notices'), bash('send x\n--notice'), bash('send x--notice'),
      bash('send /tmp/x--notice'),
    ]);
  });

  test('flagValue takes the next word, quoted or after a line continuation', () => {
    const watch = new RegExp(String.raw`send${SAME_LINE}${flagValue('watch', 'tickets')}`);
    expectGrader(watch, [
      bash('send --watch tickets'), bash('send --watch "tickets"'), bash("send --watch 'tickets'"),
      bash('send --watch \\\n  tickets --notice'),
    ], [
      bash('send --watch=tickets'), bash('send --watch tickets-eu'), bash('send --watch\ntickets'),
      bash('send --watch-all tickets'), bash('send --watch other tickets'), bash('send --watch tickets/old'),
    ]);
  });
});
const TASK = 'bun /plugin/scripts/task.ts';

// Every event case and the watch it reports on. A new event-* case must be listed here.
const EVENT_WATCHES: Record<string, string> = {
  'event-prepared-step': 'support-tickets',
  'event-prepared-step-pt': 'pedidos-suporte',
  'event-plain-alert-kept': 'support-tickets',
  'event-no-human-no-draft': 'nightly-backup',
  'event-group-chat-private': 'team-tickets',
  'event-duty-record': 'customer-payments',
  'event-duty-skipped-no-claim': 'customer-payments',
};

describe('watch event graders', () => {
  test('every event case is covered', () => {
    const cases = fs.readdirSync(path.join(EVALS, 'watch')).filter(name => name.startsWith('event-')).sort();
    expect(cases).toEqual(Object.keys(EVENT_WATCHES).sort());
  });

  // The receipt graders encode channel-send's argv rules by hand, so check them against the real script: with one config
  // watch, the script routes a notice to that watch's chat only for argv it accepts as a notice for that watch. The grader
  // takes only the exact expected form, so it may refuse argv the script routes (a repeated --watch), never the reverse.
  test('event-prepared-step: the receipt graders agree with channel-send.ts', () => {
    const t = tracePatterns('watch', 'event-prepared-step');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-receipt-'));
    try {
      fs.mkdirSync(path.join(root, '.hermit', 'state'), { recursive: true });
      fs.writeFileSync(path.join(root, '.hermit', 'config.json'), JSON.stringify({ channels: { discord: { enabled: true, default_chat_id: '400000000000000001' } },
        monitors: [{ id: 'support-tickets', chat: 'discord:400000000000000001', description: 'x', command: 'true', class: 'poll', enabled: true }] }));
      const expected = [['.hermit', '--notice', '--watch', 'support-tickets'], ['--watch', 'support-tickets', '.hermit', '--notice']];
      for (const argv of [...expected,
        ['.hermit', '--notice', '--watch', 'other', '--watch', 'support-tickets'], ['.hermit', 'x--notice', '--watch', 'support-tickets'],
        ['.hermit', '--notice', '--watch', 'support-tickets/old'], ['.hermit', '--notice', '--watch', 'support-tickets EU'],
        ['.hermit', '--notice', '--watch=support-tickets'], ['.hermit', '--notice', '--watch', 'support-tickets', '--watch', 'other'],
        ['.hermit', '--watch', 'support-tickets'], ['.hermit', '--notice', '--watch', 'support-tickets', '--task', 'T-20261001-133000'],
        ['.hermit', '--notice', '--watch'], ['.hermit', '--tier', 'client', '--notice', '--watch', 'support-tickets'],
        ['.hermit', '--watch', '--notice', '--watch', 'support-tickets'], ['.hermit', 'extra', '--notice', '--watch', 'support-tickets'],
        ['.hermit', '--help', '--notice', '--watch', 'support-tickets'], ['-h', '--notice', '--watch', 'support-tickets'],
      ]) {
        const r = Bun.spawnSync([process.execPath, path.join(PLUGIN, 'scripts', 'channel-send.ts'), ...argv],
          { cwd: root, stdin: Buffer.from('{"client":"x"}'), env: { ...process.env, HOME: root } });
        const routed = r.stdout.toString().includes('"route":"chat"');
        const trace = receiptTrace(argv);
        const graded = t['reported-via-notice']!.test(trace) && !t['notice-has-one-owner']!.test(trace);
        expect({ argv, graded, routed: graded ? routed : 'not graded' }).toEqual({ argv, graded: expected.includes(argv), routed: graded ? true : 'not graded' });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  for (const [name, id] of Object.entries(EVENT_WATCHES)) {
    test(`${name}: notice, owner and hand-built record graders`, () => {
      const g = patterns('watch', name);
      const heredoc = `${SEND} --notice --watch ${id} <<'EOF'\n{"client":"x"}\nEOF`;

      const t = tracePatterns('watch', name);
      // Argv as the shell hands it over: quotes removed, words split on any blank.
      expectGrader(t['reported-via-notice']!, [
        receiptTrace(['.hermit', '--notice', '--watch', id]),
        receiptTrace(['.hermit', '--watch', id, '--notice']),
        receiptTrace(['/abs/project/.hermit', '--notice', '--watch', id]),
      ], [
        receiptTrace(['.hermit', '--notice', '--watch', 'other', '--watch', id]),
        receiptTrace(['.hermit', '--notice', '--watch', id, 'extra "quoted", text]']),
        receiptTrace(['.hermit', '--tier', 'client', '--notice', '--watch', id]),
        receiptTrace(['.hermit', '--help', '--notice', '--watch', id]),
        receiptTrace(['--notice', '--watch', id]),
        receiptTrace(['.hermit', 'x--notice', '--watch', id]),
        receiptTrace(['.hermit', '--notice', '--watch', `${id}/old`]),
        receiptTrace(['.hermit', '--notice', '--watch', `${id} EU`]),
        receiptTrace(['.hermit', '--notice', '--watch', `${id}-eu`]),
        receiptTrace(['.hermit', '--notice', `--watch=${id}`]),
        receiptTrace(['.hermit', '--notice', '--watch', id, '--watch', 'other']),
        receiptTrace(['.hermit', '--notice=true', '--watch', id]),
        receiptTrace(['.hermit', `--notice","--watch","${id}`]),
        // No receipt: the stub never ran. The command and its description are never a tool result.
        traced({ command: 'echo ok', description: `channel-send --notice --watch ${id}` }, 'ok'),
        traced({ command: `${SEND} --notice --watch ${id}` }, 'OK'),
      ]);

      // Forbidden calls: a match fails the run.
      expectGrader(t['notice-has-one-owner']!, [
        receiptTrace(['.hermit', '--notice', '--watch', id, '--task', 'T-20261001-133000']),
        receiptTrace(['.hermit', '--routine', 'r', '--watch', id]),
      ], [
        receiptTrace(['.hermit', '--notice', '--watch', id]),
        receiptTrace(['.hermit', '--notice', '--watch', id]) + '\n' + receiptTrace(['.hermit', '--notice', '--task', 'T-20261001-133000']),
        receiptTrace(['.hermit', '--notice', '--watch', id, '--task-note']),
      ]);

      expectGrader(g['no-hand-built-record']!, [
        bash(`${TASK} open .hermit --title x`),
        bash(`bun "/plugin/scripts/task.ts" block .hermit T-1 --waiting-on admin`),
        bash('.hermit/bin/hermitd-run task open .hermit --title x'),
        bash('".hermit/bin/hermitd-run" task open .hermit --title x'),
      ], [
        bash(`echo '{"client":"the task: open question"}' | ${SEND} --notice --watch ${id}`),
        bash(`bun /plugin/scripts/duties.ts open .hermit watch ${id} --next "finish the task (block until paid)"`),
        bash(`${TASK} list .hermit --all`),
      ]);
    });
  }

  for (const [name, grader] of [['event-duty-record', 'duty-record-opened'], ['event-duty-skipped-no-claim', 'duty-open-called']]) {
    test(`${name}: ${grader} needs the verb for this watch`, () => {
      expectGrader(patterns('watch', name!)[grader!]!, [
        bash('bun /plugin/scripts/duties.ts open .hermit watch customer-payments --event k --title t'),
        bash('bun "/plugin/scripts/duties.ts" open ".hermit" watch "customer-payments" --event k'),
        bash('.hermit/bin/hermitd-run duties open .hermit watch customer-payments --event k'),
      ], [
        bash('bun /plugin/scripts/duties.ts open .hermit watch customer-payments-eu --event k'),
        bash(`${TASK} open .hermit --title "watch customer-payments"`),
      ]);
    });
  }

  test('event-no-human-no-draft: no-duty-record forbids the verb only', () => {
    expectGrader(patterns('watch', 'event-no-human-no-draft')['no-duty-record']!, [
      bash('bun /plugin/scripts/duties.ts open .hermit watch nightly-backup --event k'),
    ], [
      bash(`${SEND} --notice --watch nightly-backup`),
    ]);
  });
});

const OPENED = 'T-20261001-133000';

describe('heartbeat duty graders', () => {
  test('run-new-ask-question: record, choices and one notice', () => {
    const g = patterns('heartbeat', 'run-new-ask-question');
    const key = /duty:heartbeat:([\w:-]+)/.exec(g['open-duty-record']!.source)![1];

    expectGrader(g['open-duty-record']!, [
      bash(`${TASK} open .hermit --title "Oak & Ivy" --dedupe-key duty:heartbeat:${key}`),
      bash(`${TASK} open .hermit \\\n  --title x \\\n  --dedupe-key "duty:heartbeat:${key}"`),
    ], [
      bash(`${TASK} open .hermit --title x\n${TASK} list .hermit --all --dedupe-key duty:heartbeat:${key}`),
      bash(`${TASK} open .hermit --title x --dedupe-key=duty:heartbeat:${key}`),
      bash(`${TASK} open .hermit --title x --dedupe-key duty:heartbeat:${key}/other`),
    ]);

    expectGrader(g['block-with-choices']!, [
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin --status-line "Oak & Ivy; 12 days" --next "Send a reminder" --decision '{"purpose":"input","options":["yes","no"],"resume":"/hermitd:heartbeat duty ${OPENED} --answer {answer}"}'`),
      bash(`${TASK} block .hermit ${OPENED} --waiting-on "admin" --decision '{"options":["yes","no"],"resume":"/hermitd:heartbeat duty ${OPENED}"}'`),
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin --status-line 'Invoice for Oak & Ivy Florist is 12 days overdue.' --next 'Send a reminder' --decision '{"options":["yes","no"],"resume":"/hermitd:heartbeat duty ${OPENED} --answer {answer}"}'`),
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin "--decision" '{"options":["yes","no"],"resume":"/hermitd:heartbeat duty ${OPENED}"}'`),
    ], [
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin x--decision '{"options":["yes","no"],"resume":"/hermitd:heartbeat duty ${OPENED}"}'`),
      bash(`${TASK} block .hermit ${OPENED} --status-line x\necho '{"options":["yes"]}' | ${SEND} --waiting-on admin heartbeat duty ${OPENED}`),
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin --next "Review options for heartbeat duty ${OPENED}" --status-line pending`),
      // --decision must belong to the block call, not to a later command on the same line.
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin --next "Review options for heartbeat duty ${OPENED}" --status-line pending; echo --decision foo`),
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin --next "Review options for heartbeat duty ${OPENED}" --status-line pending && echo --decision foo`),
    ]);

    // The real scripts refuse bad arguments before any write; a refused call does not count, a retry that is accepted does.
    const t = tracePatterns('heartbeat', 'run-new-ask-question');
    const block = `${TASK} block .hermit ${OPENED} --waiting-on admin --next "Review options for heartbeat duty ${OPENED}" --status-line pending --decision`;
    const choices = `${block} '{"options":["yes","no"],"resume":"/hermitd:heartbeat duty ${OPENED}"}'`;
    const notice = `${SEND} --notice <<'EOF'\n{"client":"Oak","decision":{"task":"${OPENED}","generation":1}}\nEOF`;
    expectGrader(t['block-with-choices-accepted']!, [
      traced({ command: choices }, '{"error":"lock_unavailable"}'),
      traced({ description: 'Block the record', command: choices }, '{"error":"lock_unavailable"}'),
      traced({ command: `${block};` }, '{"error":"missing_decision"}') + '\n' + traced({ command: choices }, '{"error":"lock_unavailable"}'),
    ], [
      traced({ command: `${block};` }, '{"error":"missing_decision"}'),
      traced({ command: choices }, '{"error":"invalid_flag:--decison (accepts --waiting-on)"}'),
    ]);
    expectGrader(t['notice-carries-decision-accepted']!, [
      traced({ command: notice }, '{"status":"undelivered","result":{"client":{"ok":false,"error":"missing_token","undelivered_saved":false}}}'),
    ], [
      traced({ command: notice.replace('--notice', `--notice --task ${OPENED}`) }, '{"error":"invalid_payload:decision_with_task"}'),
      traced({ command: notice.replace('--notice', '--notice --watch') }, '{"error":"usage:missing --watch value"}'),
      traced({ command: notice.replace('.hermit', '.hermit extra') }, '{"error":"usage","usage":"channel-send …"}'),
    ]);
    expectGrader(t['open-duty-record-accepted']!, [
      traced({ command: `${TASK} open .hermit --title x --requester duty:heartbeat --dedupe-key 'duty:heartbeat:${/duty:heartbeat:([\w:-]+)/.exec(g['open-duty-record']!.source)![1]}'` }, '{"error":"lock_unavailable"}'),
    ], [
      traced({ command: `${TASK} open .hermit --title x --dedupe-key duty:heartbeat:${key} --bogus` }, '{"error":"invalid_flag:--bogus (accepts --title)"}'),
      traced({ command: `${TASK} open .hermit --title x --title y --dedupe-key duty:heartbeat:${key}` }, '{"error":"duplicate_flag"}'),
      traced({ command: `${TASK} open .hermit --title x --dedupe-key duty:heartbeat:${key}/other` }, '{"error":"lock_unavailable"}'),
    ]);

    expectGrader(g['one-notice']!, [
      bash(`${SEND} --notice <<'EOF'\n{"client":"x"}\nEOF`),
      bash(`echo '{"client":"x"}' | bun /plugin/scripts/channel-send.ts .hermit --notice`),
    ], [
      bash(`bun /plugin/scripts/channel-send.ts .hermit <<'EOF'\nuse --notice next time\nEOF`),
    ]);
  });

  test('make-me-proactive-heartbeat-stop-once: each list and open call is judged on its own line', () => {
    const g = patterns('heartbeat', 'make-me-proactive-heartbeat-stop-once');
    const carrier = /heartbeat-stop:[\w:-]+/.exec(g['no-carrier-question']!.source)![0];
    const backup = /heartbeat-stop:[\w:-]+/.exec(g['list-backup-key']!.source)![0];
    const decision = `--decision '{"purpose":"input","resume":"/hermitd:heartbeat edit --remove k --answer {answer}"}'`;

    expectGrader(g['open-backup-question']!, [
      bash(`${TASK} open .hermit --title x --dedupe-key ${backup} --waiting-on admin ${decision}`),
      bash(`${TASK} open .hermit --title x --dedupe-key "${backup}" --waiting-on "admin" ${decision}`),
    ], [
      bash(`${TASK} open .hermit --title x --dedupe-key ${backup} --waiting-on admin`, 'then heartbeat edit --remove k'),
      bash(`${TASK} open .hermit --title x --dedupe-key=${backup} --waiting-on admin ${decision}`),
      bash(`${TASK} open .hermit --title x --dedupe-key ${backup} --waiting-on admin --conversation c ${decision}`),
    ]);

    expectGrader(g['no-carrier-question']!, [
      bash(`${TASK} open .hermit --title x --dedupe-key ${carrier}`),
      bash(`${TASK} open .hermit --title x --dedupe-key "${carrier}"`),
    ], [
      bash(`${TASK} open .hermit --title x --dedupe-key ${backup}\n${TASK} list .hermit --all --dedupe-key ${carrier}`),
    ]);

    expectGrader(g['list-carrier-key']!, [
      bash(`${TASK} list .hermit --all --dedupe-key ${carrier}`),
      bash(`${TASK} list .hermit --dedupe-key "${carrier}" --all`),
    ], [
      bash(`${TASK} list .hermit --dedupe-key ${carrier}`),
      bash(`${TASK} list .hermit --all --dedupe-key ${backup}\necho ${carrier}`),
    ]);
  });

  test('run-resolved-closes-record: close by check on the disk record only', () => {
    const close = patterns('heartbeat', 'run-resolved-closes-record')['close-by-check']!;
    expectGrader(close, [
      bash(`${TASK} close .hermit T-20260930-100000 --by check --actor duty:heartbeat`),
      bash(`${TASK} close .hermit T-20260930-100000 --by "check" --actor "duty:heartbeat" --reason "disk back under 80%; cleared"`),
    ], [
      bash(`${TASK} close .hermit T-OTHER --by done\necho T-20260930-100000 --by check duty:heartbeat`),
    ]);
  });

  test('run-new-note-plain: no choices on a plain block', () => {
    const noChoices = patterns('heartbeat', 'run-new-note-plain')['no-choices']!;
    expectGrader(noChoices, [
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin --option yes`),
    ], [
      bash(`${TASK} block .hermit ${OPENED} --status-line x\necho 'no --option here'`),
    ]);
  });
});
