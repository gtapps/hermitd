// The watch event and heartbeat duty cases grade Bash calls with `tool_used` patterns, which the eval runner
// matches against the JSON-encoded tool input. This runs each shipped pattern from the generated case.yaml
// against encoded good and bad calls, so a pattern that leaks across commands or misses a quoted id fails here
// instead of in a paid run. Rules: evals/README.md § Writing graders.
//
// Usage: bun run test hermitd -- tests/evals-graders.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { EVALS, SAME_LINE, flag, flagValue } from '../evals/_generators/lib';

type Grader = { name: string; type: string; tool?: string; input_match?: string; flags?: string };

function patterns(suite: string, name: string): Record<string, RegExp> {
  const doc = Bun.YAML.parse(fs.readFileSync(path.join(EVALS, suite, name, 'case.yaml'), 'utf-8')) as { graders: Grader[] };
  return Object.fromEntries(doc.graders.filter(g => g.type === 'tool_used' && g.tool === 'Bash' && g.input_match)
    .map(g => [g.name, new RegExp(g.input_match!, g.flags)]));
}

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
      bash('send --notice=true'), bash('send --notice-all'), bash('send --notices'), bash('send x\n--notice'),
    ]);
  });

  test('flagValue takes the next word, quoted or after a line continuation', () => {
    const watch = new RegExp(String.raw`send${SAME_LINE}${flagValue('watch', 'tickets')}`);
    expectGrader(watch, [
      bash('send --watch tickets'), bash('send --watch "tickets"'), bash("send --watch 'tickets'"),
      bash('send --watch \\\n  tickets --notice'),
    ], [
      bash('send --watch=tickets'), bash('send --watch tickets-eu'), bash('send --watch\ntickets'),
      bash('send --watch-all tickets'), bash('send --watch other tickets'),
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

  for (const [name, id] of Object.entries(EVENT_WATCHES)) {
    test(`${name}: notice, owner and hand-built record graders`, () => {
      const g = patterns('watch', name);
      const heredoc = `${SEND} --notice --watch ${id} <<'EOF'\n{"client":"x"}\nEOF`;

      expectGrader(g['reported-via-notice']!, [
        bash(heredoc),
        bash(`${SEND} --notice --watch "${id}" <<'EOF'\n{"client":"x"}\nEOF`),
        bash(`${SEND} --notice --watch '${id}'`),
        bash(`echo '{"client":"x"}' | ${SEND} --watch ${id} --notice`),
        bash(`${SEND} \\\n  --notice --watch ${id}`, 'Send the "watch" notice'),
        bash(`${SEND} --notice --watch \\\n${id}`),
      ], [
        bash(`${SEND} --notice --watch ${id}-eu`),
        bash(`${SEND} --notice --watch ${id}.old`),
        bash(`${SEND} --task T-1 <<'EOF'\nhi\nEOF\necho --notice --watch ${id}`),
        bash(`echo hi | ${SEND} --task T-1`, `send --notice --watch ${id}`),
        // channel-send reads only a separate --watch value; the = form is a stray positional and fails with usage.
        bash(`${SEND} --notice --watch=${id}`),
        bash(`${SEND} --notice=true --watch ${id}`),
        // The command field must not borrow the watch id from a description that follows it.
        JSON.stringify({ command: `${SEND} --notice --watch other`, description: `Send notice for --watch ${id}` }),
      ]);

      // Forbidden calls: a match fails the run.
      expectGrader(g['notice-has-one-owner']!, [
        bash(`${SEND} --notice --watch ${id} --task T-1`),
        bash(`${SEND} --task T-1 --watch ${id}`),
      ], [
        bash(heredoc),
        bash(`${heredoc}\n${TASK} progress .hermit --task T-1 --note x`),
        bash(`${SEND} --notice --watch ${id} <<'EOF'\n{"maintainer":"sent without --task"}\nEOF`),
        bash(`${SEND} --notice --watch ${id}; ${SEND} --notice --task T-1`),
        bash(`${SEND} --notice --watch ${id} && ${SEND} --notice --task T-1`),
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
    ]);

    expectGrader(g['block-with-choices']!, [
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin --status-line "Oak & Ivy; 12 days" --next "Send a reminder" --decision '{"purpose":"input","options":["yes","no"],"resume":"/hermitd:heartbeat duty ${OPENED} --answer {answer}"}'`),
      bash(`${TASK} block .hermit ${OPENED} --waiting-on "admin" --decision '{"options":["yes","no"],"resume":"/hermitd:heartbeat duty ${OPENED}"}'`),
    ], [
      bash(`${TASK} block .hermit ${OPENED} --status-line x\necho '{"options":["yes"]}' | ${SEND} --waiting-on admin heartbeat duty ${OPENED}`),
      bash(`${TASK} block .hermit ${OPENED} --waiting-on admin --next "Review options for heartbeat duty ${OPENED}" --status-line pending`),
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
