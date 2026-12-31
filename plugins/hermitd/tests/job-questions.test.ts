// The job skill saves its questions with the task script. The JSON it teaches must be accepted, and only the right person's yes may count.
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fromChangelog } from '../evals/_generators/lib';
import { buildPlan } from '../scripts/evolve-plan';
import { nextStep, pendingStepWork, recordStep } from '../scripts/evolve-steps';
import { mint, summary } from '../scripts/lib/upgrade-attempt';
import { upgradeRun } from '../scripts/upgrade-run';
import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';

const SKILL = path.resolve(import.meta.dir, '../skills/job');
const read = (name: string) => fs.readFileSync(path.join(SKILL, name), 'utf8');

test('a member agrees a job, an operator lets the agent write it, and ending it takes back an open question', async () => {
  const save = read('save.md');
  const decision = (authority: string, generation: number) => save.match(new RegExp(`\\{"purpose":"input","authority":"${authority}"[^\`]*\\}`))![0]
    .replace('<who>', 'requester').replace('<next>', String(generation));
  const closes = read('SKILL.md').match(/`"closes_on":\["no"\]` and `"resume":"\/hermitd:job create"`/);
  expect(closes).not.toBeNull();
  const wd = setupWorkdir();
  try {
    fs.writeFileSync(path.join(wd.dir, '.hermit/config.json'), JSON.stringify({ channels: { slack: { allowed_users: ['U_BEN', 'U_RITA'], operators: ['U_RITA'] } }, chat_commands: { $access: 1 } }));
    const task = async (args: string[], stdin = '') => JSON.parse((await runScript('task.ts', { args, cwd: wd.dir, stdin })).stdout);
    const answer = (id: string, user: string, reply = 'yes') => task(['answer', '.hermit', id, '--chat', 'slack:C_TEAM', '--user', user, '--reply', reply]);
    const { id } = await task(['open', '.hermit', '--title', 'New job: Friday summary', '--done', 'Agreed and set up', '--requester', 'slack:U_BEN',
      '--conversation', 'slack:C_TEAM', '--waiting-on', 'requester', '--asked', '--dedupe-key', 'question:job:friday-summary:slack:C_TEAM', '--body-stdin',
      '--decision', '{"purpose":"input","authority":"requester","generation":1,"closes_on":["no"],"resume":"/hermitd:job create"}'], '1. A summary\n2. When you say stop\n');
    expect(fs.readFileSync(path.join(wd.dir, '.hermit/tasks', `${id}.md`), 'utf8')).toContain('1. A summary\n2. When you say stop\n');
    expect(await answer(id, 'U_BEN')).toMatchObject({ status: 'match', answer: 'yes', resume: '/hermitd:job create' });
    await task(['block', '.hermit', id, '--waiting-on', 'admin', '--status-line', 'Approve the job?', '--next', 'Set it up', '--decision', decision('admin', 2)]);
    expect(await answer(id, 'U_BEN')).toMatchObject({ status: 'refused', open_to: ['operators'] });
    // The question is sent before anyone can answer it: sending records where it was asked.
    const sent = await runScript('channel-send.ts', { args: ['.hermit', '--notice', '--task', id], cwd: wd.dir, stdin: '{"maintainer":"Ben asks for a Friday summary. Approve?","fallback":"primary"}' });
    expect(JSON.parse(sent.stdout)).toMatchObject({ status: 'relay', relay: { channel: 'slack', chat_id: 'C_TEAM' } });
    expect(await answer(id, 'U_RITA')).toMatchObject({ status: 'match', answer: 'yes', resume: '/hermitd:job create' });
    // The first real send is a new question, asked in the job's own chat. The earlier yes does not answer it.
    await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'Send this?', '--next', 'Send it once', '--asked', '--decision', decision('<who>', 3)]);
    expect(await answer(id, 'U_BEN')).toMatchObject({ status: 'match', answer: 'yes', generation: 3, resume: '/hermitd:job start' });
    // Ending the job takes the open question away, and finds it by the key the skill names.
    await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'Send this?', '--next', 'Send it once', '--asked', '--decision', decision('<who>', 4)]);
    expect((await task(['list', '.hermit', '--open', '--limit', '200', '--dedupe-prefix', 'question:job:friday-summary:'])).total).toBe(1);
    await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'The job has stopped', '--next', 'Finish or close it']);
    expect((await answer(id, 'U_BEN')).status).not.toBe('match');
  } finally { wd.cleanup(); }
});

test('the offer after an upgrade is saved once, sent with its task, and stays answered', async () => {
  const text = fromChangelog(/^\d+\. (Offer once to set up the agent's repeating work as jobs\.\n(?: +.*\n)+)/m)[1]!;
  const wd = setupWorkdir();
  try {
    const dir = path.join(wd.dir, '.hermit');
    const root = path.join(wd.dir, 'plugin');
    const list = path.join(wd.dir, 'plugins.json');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ _hermit_versions: { hermitd: '1.0.0' }, chat_commands: { $access: 1 }, send: { operator_question: ['lab_chat'] }, routes: { lab_chat: { to: 'slack:C_LAB' } },
      channels: { slack: { allowed_users: ['U_BEN', 'U_RITA'], operators: ['U_RITA'] } } }));
    for (const folder of ['.claude-plugin', 'state-templates/bin', 'scripts']) fs.mkdirSync(path.join(root, folder), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), '{"version":"1.0.1"}');
    fs.writeFileSync(path.join(root, 'state-templates/config.json.template'), '{}');
    fs.writeFileSync(path.join(root, 'CHANGELOG.md'), `## [1.0.1]\n\n### Upgrade Instructions\n\n1. ${text}`);
    fs.writeFileSync(list, '[]');
    const run = async (script: string, args: string[], stdin = '') => JSON.parse((await runScript(script, { args, cwd: wd.dir, stdin })).stdout);
    const offers = () => run('task.ts', text.match(/hermitd-run task (list [^`]*)`/)![1]!.split(' '));
    const { attempt_id: id } = mint(dir, { source: 'evolve' });
    const pending = () => pendingStepWork(dir, buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list }), root);

    expect(await upgradeRun(dir, id, 'full', root, list)).toMatchObject({ needs_model: true });
    const [step] = pending();
    nextStep(dir, id, [step!]);
    expect((await offers()).total).toBe(0);
    const decision = text.match(/--decision '(\{.*?\})'/)![1]!;
    const open = await run('task.ts', ['open', '.hermit', '--title', 'Which work should become jobs?', '--done', 'Set up, or none is wanted', '--requester', 'agent', '--waiting-on', 'admin',
      '--dedupe-key', 'question:job-offer', '--decision', decision, '--body-stdin'], '1. The Friday summary\n');
    expect(open.created).toBe(true);
    recordStep(dir, id, step!, 'done');
    const deferral = text.match(/upgrade-attempt defer <attempt-id> '(\{.*?\})'/)![1]!.replace("<this step's id>", step!.id).replace("<the task's id>", open.id);
    expect(await run('upgrade-attempt.ts', ['defer', id, deferral])).toMatchObject({ event: 'deferred', task_id: open.id });
    expect(await upgradeRun(dir, id, 'full', root, list)).toMatchObject({ needs_model: false, state: 'finalized' });

    // The report finds the question with its task, and the script picks the chat.
    expect(summary(dir, id).deferred).toMatchObject([{ source: 'job-offer', task_id: open.id }]);
    const sent = await run('channel-send.ts', ['.hermit', '--notice', '--task', open.id], '{"maintainer":"Which work should become jobs?","fallback":"primary"}');
    expect(sent).toMatchObject({ status: 'relay', relay: { channel: 'slack', chat_id: 'C_LAB' } });
    const answer = (user: string, reply: string) => run('task.ts', ['answer', '.hermit', open.id, '--chat', 'slack:C_LAB', '--user', user, '--reply', reply]);
    expect(await answer('U_BEN', 'yes')).toMatchObject({ status: 'refused' });
    expect(await answer('U_RITA', 'no')).toMatchObject({ status: 'match', answer: 'no' });
    // A no closes it, and the lookup the step starts with still finds it.
    expect(await offers()).toMatchObject({ total: 1, rows: [{ id: open.id }] });
    expect((await run('task.ts', ['list', '.hermit', '--open'])).total).toBe(0);
    expect(pending()).toEqual([]);
  } finally { wd.cleanup(); }
});
