// `upgrade-attempt event <id> reported`: the maintainer's notes go to their chat, and only a send that landed marks them.
//
// Usage: bun run test hermitd -- tests/upgrade-report.test.ts   (from the repo root)

import { afterAll, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { rows } from '../scripts/lib/channel-log';
import { mutateTask } from '../scripts/lib/tasks';
import { appendEvent, claimUpgradeReport, mint, pendingUpgradeReport, readReceipt } from '../scripts/lib/upgrade-attempt';

const wd = setupWorkdir();
const dir = path.join(wd.dir, '.hermit');
const sent: [chat: string, text: string][] = [];
const down = new Set<string>();
const server = Bun.serve({ port: 0, async fetch(req) {
  const chat = new URL(req.url).pathname.split('/')[2];
  if (req.method === 'GET') return Response.json({ type: 0 });
  if (down.has(chat)) return Response.json({}, { status: 500 });
  sent.push([chat, (await req.json() as { content: string }).content]);
  return Response.json({ id: '1' });
} });
afterAll(() => { server.stop(true); wd.cleanup(); });
const env = { AGENT_DIR: dir, HERMIT_DISCORD_API_URL: `http://127.0.0.1:${server.port}` };

let id = '';
/** An upgrade with one note for the maintainer. C1 is the home chat, C9 the lab's; `reply` is a channel only the reply tool reaches. */
function upgrade(technical: string[], note: object = { text: 'NOTES', maintainer_only: true }) {
  fs.mkdirSync(path.join(wd.dir, 'discord'), { recursive: true });
  fs.writeFileSync(path.join(wd.dir, 'discord/.env'), 'DISCORD_BOT_TOKEN=test-token\n');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    routes: { home: { to: 'discord:C1' }, lab: { to: 'discord:C9' }, reply: { to: 'custom:L1' } }, send: { technical }, chat_commands: { $access: 1 },
    channels: { discord: { enabled: true, state_dir: path.join(wd.dir, 'discord') }, custom: { enabled: true } },
  }));
  id = mint(dir, { source: 'update', targets: [{ plugin: 'hermitd', from: '1.0.0', to: '1.0.1' }] }).attempt_id;
  appendEvent(dir, id, 'note', { ...note });
  appendEvent(dir, id, 'finalized');
}
async function reported(maintainer?: string) {
  sent.length = 0;
  const { stdout } = await runScript('upgrade-attempt.ts', { cwd: wd.dir, env, args: ['event', id, 'reported', '--stdin'],
    stdin: JSON.stringify({ ...(maintainer && { maintainer }), runner_end: 'finalized' }) });
  return { ...JSON.parse(stdout), pending: pendingUpgradeReport(dir, id) };
}
const HELD = { error: 'missing_field:maintainer', pending: true };

beforeEach(() => {
  for (const name of ['tasks', 'state']) { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); fs.mkdirSync(path.join(dir, name)); }
  down.clear();
});

test.serial('notes sent inside a question stay unreported, and then go to the technical chat', async () => {
  upgrade(['lab']);
  const task = mutateTask(dir, 'open', undefined, { requester: 'agent', title: 'Fix them?', done: 'Answered', 'waiting-on': 'admin',
    decision: '{"purpose":"input","authority":"admin","generation":1,"options":["Fix them","Leave them"]}' }, '') as { id: string };
  const question = await runScript('channel-send.ts', { cwd: wd.dir, env, args: [dir, '--notice', '--task', task.id], stdin: JSON.stringify({ maintainer: 'NOTES and a question', fallback: 'primary' }) });
  expect(JSON.parse(question.stdout)).toMatchObject({ status: 'delivered', reason: 'host_only' });
  expect(await reported()).toEqual(HELD);
  expect(await reported('NOTES')).toMatchObject({ status: 'delivered', reported: true, pending: false });
  expect(sent).toEqual([['C9', 'NOTES']]);
  // A maintainer-only note stays out of what other chats may search, without the caller asking for it.
  expect(rows(dir).rows).toEqual([]);
  expect(readReceipt(dir, id).at(-1)).toMatchObject({ event: 'reported', runner_end: 'finalized' });
  expect(JSON.stringify(readReceipt(dir, id).at(-1))).not.toContain('NOTES');
  expect(await reported('NOTES')).toMatchObject({ status: 'skip', reason: 'already_reported' });
  expect(sent).toEqual([]);
});

test.serial('notes that name protected commands are saved and sent in full', async () => {
  const text = 'The lab no longer allows `git commit --no-verify`.\nRun `hermitd run settings-edit .hermit/config.json set channels.discord.operators \'["1"]\'`.';
  upgrade(['lab']);
  const saved = await runScript('upgrade-attempt.ts', { cwd: wd.dir, env, args: ['note', id, '--stdin'], stdin: JSON.stringify({ source: 'hermitd', text, maintainer_only: true }) });
  expect(JSON.parse(saved.stdout)).not.toHaveProperty('error');
  const pending = await runScript('upgrade-attempt.ts', { cwd: wd.dir, env, args: ['summary', id, '--pending-notes', '0'] });
  expect(JSON.parse(pending.stdout).notes.map((note: { text: string }) => note.text)).toEqual(['NOTES', text]);
  expect(await reported(text)).toMatchObject({ status: 'delivered', reported: true, pending: false });
  expect(sent).toEqual([['C9', text]]);
});

test.serial('notes a chat could not take are sent again at the next start', async () => {
  upgrade(['lab'], { text: 'NOTES', host_command: true });
  down.add('C9');
  expect(await reported('NOTES')).toMatchObject({ status: 'degraded', reported: false, pending: true });
  expect(await reported()).toEqual(HELD);
  down.clear();
  expect(claimUpgradeReport(dir, id)).toBe(true);
  expect(await reported('NOTES')).toMatchObject({ reported: true, pending: false });
  expect(sent).toEqual([['C9', 'NOTES']]);
});

test.serial('a chat only the reply tool reaches is confirmed after the reply, for exactly the notes handed over', async () => {
  upgrade(['reply']);
  expect(await reported('NOTES')).toMatchObject({ status: 'relay', relay: { channel: 'custom', chat_id: 'L1' }, reported: false, pending: true });
  expect(await reported()).toMatchObject({ event: 'reported', pending: false });

  upgrade(['reply']);
  await reported('NOTES');
  appendEvent(dir, id, 'note', { text: 'LATER', host_command: true });
  expect(await reported()).toEqual(HELD);

  // Cut off between the hand-over and the reply: the next start sends it again.
  upgrade(['reply']);
  await reported('NOTES');
  claimUpgradeReport(dir, id);
  expect(await reported()).toMatchObject({ error: 'missing_field:maintainer' });

  upgrade(['reply']);
  const forged = await runScript('upgrade-attempt.ts', { cwd: wd.dir, env, args: ['event', id, 'relayed'] });
  expect(JSON.parse(forged.stdout)).toEqual({ error: 'unknown_event' });
});

test.serial('no confirmation counts while another technical chat missed the notes', async () => {
  upgrade(['reply', 'lab']);
  down.add('C9');
  expect(await reported('NOTES')).toMatchObject({ status: 'degraded', relay: { chat_id: 'L1' }, reported: false });
  expect(await reported()).toEqual(HELD);
});

test.serial('notes the lab keeps on the host are reported, and an upgrade with none for the maintainer needs no text', async () => {
  upgrade(['host']);
  expect(await reported('NOTES')).toMatchObject({ status: 'delivered', reason: 'host_only', reported: true, pending: false });
  upgrade(['lab'], { text: 'For everyone' });
  expect(await reported()).toMatchObject({ event: 'reported', pending: false });
  expect(sent).toEqual([]);
});
