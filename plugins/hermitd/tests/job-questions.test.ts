// The job skill saves its questions with the task script. The JSON it teaches must be accepted, and only the right person's yes may count.
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';

const SKILL = path.resolve(import.meta.dir, '../skills/job');
const read = (name: string) => fs.readFileSync(path.join(SKILL, name), 'utf8');

test('a member agrees a job, a lead who decides jobs in that chat gives it, and ending it takes back an open question', async () => {
  const save = read('save.md');
  const decision = (authority: string, generation: number) => save.match(new RegExp(`\\{"purpose":"input","authority":"${authority}"[^\`]*\\}`))![0]
    .replace('<who>', 'requester').replace("<the job's chat>", 'slack:C_TEAM').replace('<next>', String(generation));
  const unseen = read('SKILL.md').match(/--decision '(\{"purpose"[^']*\})'/)![1]!;
  const wd = setupWorkdir();
  try {
    fs.writeFileSync(path.join(wd.dir, '.hermit/config.json'), JSON.stringify({ channels: { slack: { allowed_users: ['U_BEN', 'U_RITA', 'U_BOSS'], operators: ['U_BOSS'] } }, chat_commands: { $access: 1 },
      groups: { leads: ['slack:U_RITA'] }, chat_grants: { 'slack:C_TEAM': { 'job:manage': ['operators', 'leads'] } } }));
    const task = async (args: string[], stdin = '') => JSON.parse((await runScript('task.ts', { args, cwd: wd.dir, stdin })).stdout);
    const answer = (id: string, user: string, reply = 'yes') => task(['answer', '.hermit', id, '--chat', 'slack:C_TEAM', '--user', user, '--reply', reply]);
    const { id } = await task(['open', '.hermit', '--title', 'New job: supplier quotes', '--done', 'Agreed and set up', '--requester', 'slack:U_BEN',
      '--conversation', 'slack:C_TEAM', '--waiting-on', 'requester', '--dedupe-key', 'question:job:supplier-quotes:slack:C_TEAM', '--body-stdin',
      '--decision', unseen], '1. Quotes for new designs\n2. When you say stop\n');
    expect(fs.readFileSync(path.join(wd.dir, '.hermit/tasks', `${id}.md`), 'utf8')).toContain('1. Quotes for new designs\n2. When you say stop\n');
    // A yes before the card went out leads to the card, also when a reminder asked for it.
    expect(await answer(id, 'U_BEN')).toMatchObject({ status: 'match', answer: 'yes', resume: '/hermitd:job show create' });
    const shown = JSON.stringify({ ...JSON.parse(unseen), generation: 2, resume: '/hermitd:job create' });
    expect(await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'Shall I do it like this?', '--next', 'Set it up', '--asked', '--decision', shown])).toMatchObject({ asked: true });
    // A change without a yes puts the question back, so a yes to a reminder never covers what nobody saw.
    await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'Shall I do it like this?', '--next', 'Show the change', '--decision', unseen]);
    await task(['note', '.hermit', id], '2. On 30 June\n');
    expect(await answer(id, 'U_BEN')).toMatchObject({ status: 'match', answer: 'yes', generation: 3, resume: '/hermitd:job show create' });
    await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'Shall I do it like this?', '--next', 'Set it up', '--asked', '--decision', shown]);
    expect(await answer(id, 'U_BEN')).toMatchObject({ status: 'match', answer: 'yes', generation: 4, resume: '/hermitd:job create' });
    await task(['block', '.hermit', id, '--waiting-on', 'admin', '--status-line', 'Approve the job?', '--next', 'Set it up', '--decision', decision('admin', 5)]);
    expect(await answer(id, 'U_BEN')).toMatchObject({ status: 'refused', open_to: ['operators', 'leads'] });
    // The question is sent before anyone can answer it: sending records where it was asked.
    const sent = await runScript('channel-send.ts', { args: ['.hermit', '--notice', '--task', id], cwd: wd.dir, stdin: '{"maintainer":"Ben asks me to handle supplier quotes. Approve?","fallback":"primary"}' });
    expect(JSON.parse(sent.stdout)).toMatchObject({ status: 'relay', relay: { channel: 'slack', chat_id: 'C_TEAM' } });
    expect(await answer(id, 'U_RITA')).toMatchObject({ status: 'match', answer: 'yes', resume: '/hermitd:job create' });
    // The first real send is a new question, asked in the job's own chat. The earlier yes does not answer it.
    await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'Send this?', '--next', 'Send it once', '--asked', '--decision', decision('<who>', 6)]);
    expect(await answer(id, 'U_BEN')).toMatchObject({ status: 'match', answer: 'yes', generation: 6, resume: '/hermitd:job start' });
    // Ending the job takes the open question away, and finds it by the key the skill names.
    await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'Send this?', '--next', 'Send it once', '--asked', '--decision', decision('<who>', 7)]);
    expect((await task(['list', '.hermit', '--open', '--limit', '200', '--dedupe-prefix', 'question:job:supplier-quotes:'])).total).toBe(1);
    await task(['block', '.hermit', id, '--waiting-on', 'requester', '--status-line', 'The job has stopped', '--next', 'Finish or close it']);
    expect((await answer(id, 'U_BEN')).status).not.toBe('match');
  } finally { wd.cleanup(); }
});
