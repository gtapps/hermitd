import { upgraded } from './helpers/access';
import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { mergeGroupEntry } from '../scripts/channel-access';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-channel-access-');
afterAll(cleanup);

const entry = { requireMention: true, allowFrom: [] };
const access = {
  dmPolicy: 'allowlist', allowFrom: ['1'], pending: { ABC123: { senderId: '2', chatId: '3', expiresAt: 1 } },
  mentionPatterns: ['hello'], unknown: { keep: true },
  groups: { '123': entry, '456': entry },
};

test('mergeGroupEntry creates a group without mutating its inputs', () => {
  const original = { dmPolicy: 'pairing' };
  const result = mergeGroupEntry(original, '123', entry);
  expect(result).toEqual({ ...original, groups: { '123': entry } });
  result.groups!['123'].allowFrom!.push('7');
  expect(original).toEqual({ dmPolicy: 'pairing' });
  expect(entry.allowFrom).toEqual([]);
});

test('mergeGroupEntry replaces an entry and preserves siblings and other groups', () => {
  const replacement = { requireMention: false, allowFrom: ['9'] };
  expect(mergeGroupEntry(access, '123', replacement)).toEqual({
    ...access, groups: { '123': replacement, '456': entry },
  });
  expect(access.groups['123']).toEqual(entry);
});

function fixture(channel: string) {
  const dir = freshDir();
  const channelDir = path.join(dir, 'channel');
  const home = path.join(dir, 'home');
  fs.mkdirSync(channelDir);
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    permission_mode: 'bypassPermissions',
    channels: { [channel]: { state_dir: channelDir, passive_chats: ['456'], shared_chats: ['456'] } },
    chat_commands: { $access: 1 },
  }));
  const file = path.join(channelDir, 'access.json');
  fs.writeFileSync(file, JSON.stringify(access), { mode: 0o644 });
  const run = (verb: string, args: string[] = [], env: Record<string, string> = {}) => runScript('channel-access.ts', {
    args: [dir, verb, channel, ...args],
    env: { AGENT_DIR: dir, DISCORD_STATE_DIR: '', TELEGRAM_STATE_DIR: '', CLAUDE_CONFIG_DIR: home, ...env },
  });
  return { dir, file, channelDir, home, configFile, run };
}

function rows(dir: string): any[] {
  const file = path.join(dir, 'state/settings-audit.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

const groupArgs = ['123', '--mention', 'no', '--allow', 'none', '--shared', 'no', '--passive', 'yes'];

function blockConfigWrite(configFile: string): Record<string, string> {
  const preload = path.join(path.dirname(configFile), 'block-config-write.ts');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    `fs.mkdirSync(${JSON.stringify(configFile)} + '.' + process.pid + '.tmp');`,
  ].join('\n'));
  return { BUN_OPTIONS: `--preload=${preload}` };
}

function peopleFixture(channel = 'custom') {
  const f = fixture(channel);
  const data = {
    ...access,
    groups: {
      ...access.groups,
      '123': { requireMention: true, allowFrom: ['joana'], extension: 'keep' },
      'open-chat': {},
    },
  };
  fs.writeFileSync(f.file, JSON.stringify(data));
  return { ...f, data };
}

test('show reports approvers, enrolled chats, and effective chat options without writes', async () => {
  const f = peopleFixture();
  const files = [f.file, f.configFile].map(file => fs.readFileSync(file));
  const summary = { channel: 'custom', approvers: ['1'], chats: ['123', '456', 'open-chat'] };
  const all = await f.run('show');
  expect(all.exitCode).toBe(0);
  expect(JSON.parse(all.stdout)).toEqual(summary);
  const one = await f.run('show', ['456']);
  expect(one.exitCode).toBe(0);
  expect(JSON.parse(one.stdout)).toEqual({
    ...summary, chat_id: '456', requireMention: true, allowFrom: 'anyone', passive: true, shared: true,
  });
  expect([f.file, f.configFile].map(file => fs.readFileSync(file))).toEqual(files);
  expect(rows(f.dir)).toEqual([]);
});

test('group-allow changes only the sender list and repeats are no-ops', async () => {
  const f = peopleFixture();
  const config = fs.readFileSync(f.configFile);
  for (const [args, senders] of [
    [['--add', 'joana,hugo,hugo'], ['joana', 'hugo']],
    [['--remove', 'joana'], ['hugo']],
    [['--open'], []],
  ] as const) {
    const result = await f.run('group-allow', ['123', ...args]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      changed: true, channel: 'custom', chat_id: '123', allowFrom: senders.length ? senders : 'anyone',
    });
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({
      ...f.data, groups: { ...f.data.groups, '123': { ...f.data.groups['123'], allowFrom: senders } },
    });
    const bytes = fs.readFileSync(f.file);
    const audit = rows(f.dir);
    expect(audit.at(-1)?.path).toBe('groups.123.allowFrom');
    const repeat = await f.run('group-allow', ['123', ...args]);
    expect(repeat.exitCode).toBe(0);
    expect(JSON.parse(repeat.stdout)).toEqual({ changed: false });
    expect(fs.readFileSync(f.file)).toEqual(bytes);
    expect(rows(f.dir)).toEqual(audit);
  }
  expect(fs.readFileSync(f.configFile)).toEqual(config);
});

for (const [verb, args, error] of [
  ['show', ['missing'], 'chat_not_enrolled'],
  ['show', ['123', 'extra'], 'invalid_options'],
  ['group-allow', ['missing', '--open'], 'chat_not_enrolled'],
  ['group-allow', ['456', '--add', 'hugo'], 'passive_chat'],
  ['group-allow', ['open-chat', '--add', 'hugo'], 'chat_open'],
  ['group-allow', ['123', '--remove', 'joana'], 'last_sender'],
  ['group-allow', ['123', '--add', 'a/b'], 'invalid_id'],
  ['group-allow', ['123', '--open', 'extra'], 'invalid_options'],
  ['group-remove', ['missing'], 'chat_not_enrolled'],
  ['group-remove', ['123', 'extra'], 'invalid_options'],
  ['unpair', ['a/b'], 'invalid_id'],
  ['unpair', ['..'], 'invalid_id'],
  ['unpair', ['1', 'extra'], 'invalid_options'],
] as const) {
  test(`${verb} refuses ${error} without writes`, async () => {
    const f = peopleFixture();
    const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
    fs.writeFileSync(f.configFile, JSON.stringify(upgraded(config)));
    const files = [f.file, f.configFile].map(file => fs.readFileSync(file));
    const result = await f.run(verb, [...args]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error });
    expect([f.file, f.configFile].map(file => fs.readFileSync(file))).toEqual(files);
    expect(rows(f.dir)).toEqual([]);
  });
}

test('group-remove drops access before config and completes on a retry after partial persistence', async () => {
  const f = peopleFixture();
  const config = fs.readFileSync(f.configFile);
  const failed = await f.run('group-remove', ['456'], blockConfigWrite(f.configFile));
  expect(failed.exitCode).toBe(1);
  expect(JSON.parse(failed.stdout)).toEqual({ error: 'partial_access_written' });
  expect(failed.stderr).toContain('re-run the same command');
  expect(fs.readFileSync(f.configFile)).toEqual(config);
  expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).groups['456']).toBeUndefined();
  expect(rows(f.dir).map(row => row.path)).toEqual(['groups.456']);
  const result = await f.run('group-remove', ['456']);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ changed: true, channel: 'custom', chat_id: '456' });
  expect(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).channels.custom).toMatchObject({
    passive_chats: [], shared_chats: [],
  });
  expect(rows(f.dir).map(row => row.path)).toEqual([
    'groups.456', 'channels.custom.passive_chats', 'channels.custom.shared_chats',
  ]);
});

{
  test('unpair warns about the last approver and an operator', async () => {
    const f = peopleFixture();
    const approved = path.join(f.channelDir, 'approved');
    fs.mkdirSync(approved);
    const marker = path.join(approved, '1');
    fs.writeFileSync(marker, 'dm');
    const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
    config.channels.custom.operators = ['1'];
    fs.writeFileSync(f.configFile, JSON.stringify(config));
    const result = await f.run('unpair', ['1']);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      changed: true, channel: 'custom', sender_id: '1', warnings: ['last_approver', 'primary_operator'],
    });
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({ ...f.data, allowFrom: [] });
    expect(fs.existsSync(marker)).toBe(false);
    const audit = rows(f.dir);
    expect(audit.map(row => row.path)).toEqual(['approved.1', 'allowFrom']);
    const repeat = await f.run('unpair', ['1']);
    expect(repeat.exitCode).toBe(0);
    expect(JSON.parse(repeat.stdout)).toEqual({ changed: false });
    expect(rows(f.dir)).toEqual(audit);
  });
}

test('unpair skips the operator warning when the sender holds no operator role', async () => {
  for (const extra of [{ operators: ['1'], allowed_users: ['2'] }]) {
    const f = peopleFixture();
    const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
    Object.assign(config.channels.custom, extra);
    fs.writeFileSync(f.configFile, JSON.stringify(config));
    const result = await f.run('unpair', ['1']);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).warnings).toEqual(['last_approver']);
  }
});

test('Discord resolves all thread types to the parent before reading or changing access', async () => {
  const f = peopleFixture('discord');
  fs.writeFileSync(path.join(f.channelDir, '.env'), 'DISCORD_BOT_TOKEN=fixture');
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    const type = Number(new URL(req.url).pathname.split('/').at(-1));
    return Response.json({ type, parent_id: '123' });
  } });
  try {
    const env = { HERMIT_DISCORD_API_URL: server.url.origin };
    for (const thread of ['10', '11', '12']) {
      const result = await f.run('show', [thread], env);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ chat_id: '123', allowFrom: ['joana'] });
    }
    expect(fs.existsSync(path.join(f.dir, 'state'))).toBe(false);
    const result = await f.run('group-allow', ['12', '--add', 'hugo'], env);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ chat_id: '123', allowFrom: ['joana', 'hugo'] });
  } finally { server.stop(true); }
});

for (const channel of ['discord', 'telegram']) {
  for (const source of ['state', 'home', 'home+state']) {
    test(`${channel} pairs from ${source}, writes approval and consumes code only once`, async () => {
      const f = fixture(channel);
      const file = source === 'state' ? f.file : path.join(f.home, 'channels', channel, 'access.json');
      if (source === 'home') fs.unlinkSync(f.file);
      if (source === 'home+state') fs.writeFileSync(f.file, JSON.stringify({ ...access, pending: {} }));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...access, pending: { ABC123: { senderId: '7', chatId: '8', expiresAt: Date.now() + 60000 } } }));
      const result = await f.run('pair', ['ABC123']);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ channel, sender_id: '7', file: source, home: 'set' });
      expect(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).channels[channel]).toEqual({
        state_dir: f.channelDir, passive_chats: ['456'], shared_chats: ['456'],
      });
      expect(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).routes).toEqual({ home: { to: `${channel}:8` } });
      const configBytes = fs.readFileSync(f.configFile);
      const paired = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(paired.allowFrom).toEqual(['1', '7']);
      expect(paired.pending).toEqual({});
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(path.join(path.dirname(file), 'approved/7'), 'utf8')).toBe('8');
      if (source === 'home+state') {
        expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).allowFrom).toEqual(['1', '7']);
        expect(fs.readFileSync(path.join(f.channelDir, 'approved/7'), 'utf8')).toBe('8');
      }
      if (source === 'home') expect(fs.existsSync(f.file)).toBe(false);
      const bytes = fs.readFileSync(file);
      const audit = rows(f.dir);
      expect(audit.length).toBeGreaterThan(0);
      expect(audit.every(row => row.actor === 'channel-access')).toBe(true);
      expect(JSON.parse((await f.run('pair', ['ABC123'])).stdout)).toEqual({ error: 'code_unknown' });
      expect(fs.readFileSync(file)).toEqual(bytes);
      expect(fs.readFileSync(f.configFile)).toEqual(configBytes);
      expect(rows(f.dir)).toEqual(audit);
    });
  }

  for (const [name, existing, expected] of [
    ['an existing home chat', { default_chat_id: '5' }, { to: `${channel}:5` }],
  ] as const) {
    test(`${channel} pair keeps ${name}`, async () => {
      const f = fixture(channel);
      const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
      Object.assign(config.channels[channel], existing);
      fs.writeFileSync(f.configFile, JSON.stringify(upgraded(config)));
      fs.writeFileSync(f.file, JSON.stringify({ ...access, pending: { ABC123: { senderId: '7', chatId: '8', expiresAt: Date.now() + 60000 } } }));
      const configBytes = fs.readFileSync(f.configFile);
      const result = await f.run('pair', ['ABC123']);
      expect(JSON.parse(result.stdout)).toEqual({ channel, sender_id: '7', file: 'state', home: 'kept' });
      expect(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).routes.home).toEqual(expected);
      expect(fs.readFileSync(f.configFile)).toEqual(configBytes);
    });
  }

  test(`${channel} pair still succeeds when the home chat cannot be written`, async () => {
    const f = fixture(channel);
    fs.writeFileSync(f.file, JSON.stringify({ ...access, pending: { ABC123: { senderId: '7', chatId: '8', expiresAt: Date.now() + 60000 } } }));
    const configBytes = fs.readFileSync(f.configFile);
    const result = await f.run('pair', ['ABC123'], blockConfigWrite(f.configFile));
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ channel, sender_id: '7', file: 'state', home: 'failed' });
    expect(result.stderr).toContain('home chat not set');
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).allowFrom).toEqual(['1', '7']);
    expect(fs.readFileSync(f.configFile)).toEqual(configBytes);
  });

  for (const expired of [false, true]) {
    test(`${channel} refuses ${expired ? 'expired' : 'unknown'} code without writing`, async () => {
      const f = fixture(channel);
      fs.writeFileSync(f.file, JSON.stringify({ ...access, pending: expired ? { ABC123: { senderId: '7', chatId: '8', expiresAt: 1 } } : {} }));
      const bytes = fs.readFileSync(f.file);
      const result = await f.run('pair', ['ABC123']);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({ error: `code_${expired ? 'expired' : 'unknown'}` });
      expect(fs.readFileSync(f.file)).toEqual(bytes);
      expect(rows(f.dir)).toEqual([]);
    });
  }

  for (const policy of ['pairing', 'allowlist', 'disabled']) {
    test(`${channel} policy ${policy} is stable on repeat`, async () => {
      const f = fixture(channel);
      expect(JSON.parse((await f.run('policy', [policy])).stdout)).toEqual({ channel, policy });
      expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).dmPolicy).toBe(policy);
      const bytes = fs.readFileSync(f.file);
      const audit = rows(f.dir);
      expect((await f.run('policy', [policy])).exitCode).toBe(0);
      expect(fs.readFileSync(f.file)).toEqual(bytes);
      expect(rows(f.dir)).toEqual(audit);
    });
  }

  for (const ack of [undefined, '', 'custom']) {
    test(`${channel} defaults preserve ${JSON.stringify(ack)} and repeat without audit`, async () => {
      const f = fixture(channel);
      fs.writeFileSync(f.file, JSON.stringify({ ...access, ackReaction: ack }));
      expect(JSON.parse((await f.run('ensure-defaults')).stdout)).toEqual({ ack: ack === undefined ? 'set' : 'kept' });
      expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).ackReaction).toBe(ack ?? '👀');
      const bytes = fs.readFileSync(f.file);
      const audit = rows(f.dir);
      expect(JSON.parse((await f.run('ensure-defaults')).stdout)).toEqual({ ack: 'kept' });
      expect(fs.readFileSync(f.file)).toEqual(bytes);
      expect(rows(f.dir)).toEqual(audit);
    });
  }

  test(`${channel} replaces group options both ways, unions patterns, keeps siblings and audits leaves`, async () => {
    const f = fixture(channel);
    const args = [...groupArgs, '--nicknames', '["hello","bot"]', '--ack-off'];
    const result = await f.run('group-add', args);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ channel, chat_id: '123', mention: false, allow: 'anyone', shared: false, passive: true, patterns: 2, ack: 'off' });
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({
      ...access, groups: { ...access.groups, '123': { requireMention: false, allowFrom: [] } },
      mentionPatterns: ['hello', 'bot'], ackReaction: '',
    });
    expect(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).channels[channel]).toMatchObject({ passive_chats: ['456', '123'], shared_chats: ['456'] });
    expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
    const files = [f.file, f.configFile].map(file => fs.readFileSync(file));
    const audit = rows(f.dir);
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every(row => row.actor === 'channel-access')).toBe(true);
    expect(audit.some(row => row.path === 'groups.123.requireMention')).toBe(true);
    expect((await f.run('group-add', args)).exitCode).toBe(0);
    expect([f.file, f.configFile].map(file => fs.readFileSync(file))).toEqual(files);
    expect(rows(f.dir)).toEqual(audit);
    expect((await f.run('group-add', ['123', '--mention', 'yes', '--allow', '1,-2', '--shared', 'yes', '--passive', 'no'])).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).channels[channel]).toMatchObject({ passive_chats: ['456'], shared_chats: ['456', '123'] });
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).groups['123']).toEqual({ requireMention: true, allowFrom: ['1', '-2'] });
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).ackReaction).toBe('');
  });

  const failures = [
    { token: 'invalid_policy', verb: 'policy', args: ['open'] },
    { token: 'invalid_id', verb: 'group-add', args: ['abc/def', ...groupArgs.slice(1)] },
    { token: 'invalid_regex', verb: 'group-add', args: [...groupArgs, '--nicknames', '["["]'] },
    { token: 'invalid_options', verb: 'group-add', args: [...groupArgs, '--nicknames', '[1]'] },
    { token: 'passive_needs_open_group', verb: 'group-add', args: groupArgs.map((v, i) => i === 2 ? 'yes' : v) },
    { token: 'passive_needs_open_group', verb: 'group-add', args: groupArgs.map((v, i) => i === 4 ? '1' : v) },
    ...['--mention', '--allow', '--shared', '--passive'].map(flag => ({ token: 'invalid_options', verb: 'group-add', args: groupArgs.filter((_, i) => i !== groupArgs.indexOf(flag) && i !== groupArgs.indexOf(flag) + 1) })),
  ];
  for (const failure of failures) {
    test(`${channel} refuses ${failure.token} ${failure.args.join(' ')} before writing`, async () => {
      const f = fixture(channel);
      const files = [f.file, f.configFile].map(file => fs.readFileSync(file));
      const result = await f.run(failure.verb, failure.args);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({ error: failure.token });
      expect([f.file, f.configFile].map(file => fs.readFileSync(file))).toEqual(files);
      expect(rows(f.dir)).toEqual([]);
    });
  }

  test(`${channel} reports partial config persistence and succeeds on rerun`, async () => {
    const f = fixture(channel);
    const bytes = fs.readFileSync(f.file);
    fs.chmodSync(f.channelDir, 0o500);
    try {
      const result = await f.run('group-add', groupArgs);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({ error: 'partial_config_written' });
      expect(result.stderr).toContain('re-run the same command');
      expect(fs.readFileSync(f.file)).toEqual(bytes);
      expect(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).channels[channel].passive_chats).toEqual(['456', '123']);
    } finally { fs.chmodSync(f.channelDir, 0o700); }
    expect((await f.run('group-add', groupArgs)).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).groups['123'].requireMention).toBe(false);
  });
}

for (const token of ['no_access_file', 'policy_disabled', 'no_config', 'no_channel_config', 'foreign_state_dir']) {
  test(`CLI retains ${token} refusal without writes`, async () => {
    const f = fixture('discord');
    if (token === 'no_access_file') fs.unlinkSync(f.file);
    if (token === 'no_config') fs.unlinkSync(f.configFile);
    if (token === 'policy_disabled') fs.writeFileSync(f.file, JSON.stringify({ ...access, dmPolicy: 'disabled' }));
    const before = fs.existsSync(f.file) ? fs.readFileSync(f.file) : null;
    const result = await runScript('channel-access.ts', {
      args: [token === 'foreign_state_dir' ? path.join(f.dir, 'other') : f.dir, 'group-add', token === 'no_channel_config' ? 'slack' : 'discord', ...groupArgs],
      env: { AGENT_DIR: f.dir, DISCORD_STATE_DIR: '', TELEGRAM_STATE_DIR: '' },
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error: token === 'foreign_state_dir' ? `${token}:${f.dir}` : token });
    expect(fs.existsSync(f.file) ? fs.readFileSync(f.file) : null).toEqual(before);
    expect(rows(f.dir)).toEqual([]);
  });
}

test('configured custom channels support every existing verb and non-numeric ids', async () => {
  const f = fixture('custom');
  fs.writeFileSync(f.file, JSON.stringify({ ...access, pending: { ABC123: {
    senderId: 'joana@example', chatId: 'dm;joana', expiresAt: Date.now() + 60000,
  } } }));
  expect((await f.run('pair', ['ABC123'])).exitCode).toBe(0);
  expect((await f.run('policy', ['allowlist'])).exitCode).toBe(0);
  expect((await f.run('ensure-defaults')).exitCode).toBe(0);
  expect((await f.run('group-add', ['group~general', ...groupArgs.slice(1)])).exitCode).toBe(0);
  expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toMatchObject({
    allowFrom: ['1', 'joana@example'],
    groups: { 'group~general': { requireMention: false, allowFrom: [] } },
  });
});

for (const malformed of [null, [], {}, { dmPolicy: null }, { allowFrom: [1] },
  { groups: [] }, { groups: { chat: null } }, { groups: { chat: { requireMention: 'no' } } },
  { groups: { chat: { allowFrom: null } } }, { pending: [] }]) {
  test(`custom access refuses ${JSON.stringify(malformed)} without writing`, async () => {
    const f = fixture('custom');
    const bytes = JSON.stringify(malformed);
    fs.writeFileSync(f.file, bytes);
    const result = await f.run('ensure-defaults');
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error: 'access_format_unsupported' });
    expect(fs.readFileSync(f.file, 'utf8')).toBe(bytes);
    expect(rows(f.dir)).toEqual([]);
  });
}

for (const channel of ['discord', 'telegram']) {
  test(`${channel} policy after home pairing works before the location move`, async () => {
    const f = fixture(channel);
    fs.unlinkSync(f.file);
    const file = path.join(f.home, 'channels', channel, 'access.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...access, dmPolicy: 'pairing', pending: { ABC123: { senderId: '7', chatId: '8', expiresAt: Date.now() + 60000 } } }));
    expect((await f.run('pair', ['ABC123'])).exitCode).toBe(0);
    expect((await f.run('policy', ['allowlist'])).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).dmPolicy).toBe('allowlist');
  });
}

for (const markerState of ['present', 'absent', 'unreadable']) {
  test(`pairing tolerates ${markerState} first-chat evidence`, async () => {
    const f = fixture('telegram');
    const marker = path.join(f.dir, 'state/first-chat-pending.json');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    if (markerState !== 'absent') fs.writeFileSync(marker, markerState === 'present' ? '{"private_chats":[]}' : 'bad json');
    fs.writeFileSync(f.file, JSON.stringify({ ...access, pending: { ABC123: {
      senderId: '7', chatId: '8', expiresAt: Date.now() + 60000,
    } } }));
    expect((await f.run('pair', ['ABC123'])).exitCode).toBe(0);
    if (markerState === 'present') expect(JSON.parse(fs.readFileSync(marker, 'utf8')).private_chats).toEqual([
      { channel: 'telegram', chat_id: '8', sender_id: '7' },
    ]);
    if (markerState === 'absent') expect(fs.existsSync(marker)).toBe(false);
    if (markerState === 'unreadable') expect(fs.readFileSync(marker, 'utf8')).toBe('bad json');
  });
}

describe('group-listen', () => {
  const state = (f: ReturnType<typeof fixture>) => ({
    config: Object.values<any>(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).channels)[0],
    groups: fs.existsSync(f.file) ? JSON.parse(fs.readFileSync(f.file, 'utf8')).groups : undefined,
  });
  const setup = (f: ReturnType<typeof fixture>, entry: object, groups?: object) => {
    const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
    Object.assign(Object.values<any>(config.channels)[0], entry);
    fs.writeFileSync(f.configFile, JSON.stringify(config));
    if (groups) fs.writeFileSync(f.file, JSON.stringify({ ...access, groups }));
    return f;
  };
  const listen = async (f: ReturnType<typeof fixture>, chat: string, mode: string, env = {}) => {
    const result = await f.run('group-listen', [chat, mode], env);
    return result.exitCode === 0 ? JSON.parse(result.stdout) : result.stdout + result.stderr;
  };

  test('turns a chat on and off, and changes nothing else about it', async () => {
    const f = setup(fixture('custom'), { bot_user_id: '9', allowed_users: ['joana'] }, { '456': { requireMention: true, allowFrom: [], extension: 'keep' }, '7': { requireMention: true, allowFrom: ['x'] } });
    const before = state(f);
    expect(await listen(f, '456', 'on')).toEqual({ changed: true, channel: 'custom', chat_id: '456', listen: 'on', passive: false });
    expect(state(f)).toEqual({ config: { ...before.config, passive_chats: [] }, groups: { ...before.groups, '456': { requireMention: false, allowFrom: [], extension: 'keep' } } });
    expect(await listen(f, '456', 'on')).toMatchObject({ changed: false });
    // Still recorded, so a mention later has its context.
    expect(await listen(f, '456', 'off')).toMatchObject({ changed: true, listen: 'off', passive: true });
    expect(state(f)).toEqual({ config: before.config, groups: { ...before.groups, '456': { requireMention: false, allowFrom: [], extension: 'keep' } } });
    expect(await listen(f, '456', 'off')).toMatchObject({ changed: false });
  });

  for (const [name, entry, allowFrom] of [['no way to recognize a mention', {}, []], ['a list of who may write', { bot_user_id: '9' }, ['joana']]] as const) {
    test(`off with ${name} asks the plugin for mentions only`, async () => {
      const f = setup(fixture('custom'), { ...entry, passive_chats: [] }, { '456': { requireMention: false, allowFrom } });
      expect(await listen(f, '456', 'off')).toMatchObject({ changed: true, passive: false });
      expect(state(f)).toMatchObject({ config: { passive_chats: [] }, groups: { '456': { requireMention: true, allowFrom } } });
    });
  }

  test('off on Discord with only a username asks the plugin, since a mention there carries the id', async () => {
    const f = setup(fixture('discord'), { bot_username: 'bot', passive_chats: [] }, { '456': { requireMention: false, allowFrom: [] } });
    expect(await listen(f, '456', 'off')).toMatchObject({ changed: true, passive: false });
    expect(state(f)).toMatchObject({ config: { passive_chats: [] }, groups: { '456': { requireMention: true } } });
  });

  test('a chat nobody let in, a wrong mode and a failed write change nothing they should not', async () => {
    const f = setup(fixture('custom'), { bot_user_id: '9' }, { '456': { requireMention: true, allowFrom: [] } });
    const files = [f.file, f.configFile].map(file => fs.readFileSync(file));
    expect(await listen(f, '999', 'on')).toContain('chat_not_enrolled');
    expect(await listen(f, '456', 'maybe')).toContain('invalid_options');
    expect(await listen(f, '456', 'on', blockConfigWrite(f.configFile))).not.toBeObject();
    expect([f.file, f.configFile].map(file => fs.readFileSync(file))).toEqual(files);
  });

  test('a damaged passive list is left as it is, so no other chat starts waking the agent', async () => {
    for (const [mode, requireMention] of [['off', false], ['on', true]] as const) {
      const f = setup(fixture('custom'), { bot_user_id: '9', passive_chats: ['7', 123] }, { '456': { requireMention, allowFrom: [] } });
      const files = [f.file, f.configFile].map(file => fs.readFileSync(file));
      expect(await listen(f, '456', mode)).toContain('passive_chats_invalid');
      expect([f.file, f.configFile].map(file => fs.readFileSync(file))).toEqual(files);
    }
  });

  test('where the plugin decides what arrives, only the passive list changes and the result says so', async () => {
    const f = setup(fixture('teamchat'), { passive_chats: [] });
    fs.unlinkSync(f.file);
    const room = 'room:!abc:example.org';
    expect(await listen(f, room, 'off')).toContain('no_bot_identity');
    setup(f, { bot_username: 'bot' });
    expect(await listen(f, room, 'off')).toMatchObject({ changed: true, listen: 'off', plugin_decides_delivery: true });
    expect(state(f).config.passive_chats).toEqual([room]);
    expect(await listen(f, room, 'on')).toMatchObject({ changed: true, listen: 'on', plugin_decides_delivery: true });
    expect(state(f)).toMatchObject({ config: { passive_chats: [] }, groups: undefined });
  });
});

const unmanagedChannel = (contents?: string, install = true) => {
  const f = fixture('teamchat');
  if (contents === undefined) fs.unlinkSync(f.file); else fs.writeFileSync(f.file, contents);
  const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
  Object.assign(config.channels.teamchat, { plugin: 'team-channel', marketplace: 'tools' });
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  const root = path.join(f.dir, 'plugin');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'README.md'), '# Team chat\n');
  if (install) {
    fs.mkdirSync(path.join(f.home, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(f.home, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'team-channel@tools': [{ scope: 'user', installPath: root }] } }));
  }
  return { ...f, guide: path.join(root, 'README.md') };
};

for (const [reason, contents] of [['no_access_file', undefined], ['access_format_unsupported', '{"people":[]}']] as const) {
  test(`${reason} names the plugin guide for every people verb, whatever the ID looks like`, async () => {
    const f = unmanagedChannel(contents);
    const room = 'matrix:room:!abc:example.org';
    for (const [verb, args] of [['show', []], ['show', [room]], ['group-allow', [room, '--add', '@bob:example.org']],
      ['group-remove', [room]], ['unpair', ['@bob:example.org']]] as [string, string[]][]) {
      const result = await f.run(verb, args);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({ error: reason, note: expect.stringContaining('Do not say that someone can write'),
        state_dir: f.channelDir, guide: f.guide });
    }
    expect(rows(f.dir)).toEqual([]);
  });
}

test('an access file that cannot be read gives the note too', async () => {
  const f = unmanagedChannel();
  fs.mkdirSync(f.file);
  expect(JSON.parse((await f.run('show', ['matrix:room:!abc:example.org'])).stdout))
    .toMatchObject({ error: 'access_file_unreadable', note: expect.stringContaining('Do not say that someone can write') });
});

test('the note leaves out a guide it cannot find', async () => {
  const f = unmanagedChannel(undefined, false);
  const out = JSON.parse((await f.run('show')).stdout);
  expect(out.note).toBeString();
  expect(out).not.toHaveProperty('guide');
});

test('connector gets the bare token, since people are paired on the host', async () => {
  const f = fixture('connector');
  fs.unlinkSync(f.file);
  expect(JSON.parse((await f.run('show')).stdout)).toEqual({ error: 'no_access_file' });
});

test('the plugin-own-list eval carries the live note', async () => {
  const { note } = JSON.parse((await unmanagedChannel().run('show')).stdout);
  const text = fs.readFileSync(path.join(import.meta.dir, '../evals/channel-routing/chat-access-plugin-own-list/case.yaml'), 'utf8');
  expect(text.split(JSON.stringify(note))).toHaveLength(3);
});

describe('a plugin that ships an access script', () => {
  const room = 'matrix:room:!abc:example.org';
  // Reads its answer from `list.json` in the channel's state folder; `mode` makes it misbehave.
  const SCRIPT = `import fs from 'node:fs';
const [verb, chat, ...ids] = process.argv.slice(2);
const file = process.env.CHANNEL_STATE_DIR + '/list.json';
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.appendFileSync(process.env.CHANNEL_STATE_DIR + '/calls.log', JSON.stringify({ verb, chat, ids, cwd: process.cwd(), env: Object.keys(process.env) }) + '\\n');
if (state.mode === 'crash' && verb !== 'show') { console.log('{"error":"disk_full"}'); process.exit(1); }
if (state.mode === 'garbage') { console.log('ok'); process.exit(0); }
if (state.mode === 'refuse' && verb !== 'show') { console.log(JSON.stringify({ status: 'refused', reason: 'managed_elsewhere', detail: 'Ask the team owner.' })); process.exit(0); }
if (state.mode === 'drop' && verb === 'add') state.people = ids;
else if (state.mode !== 'ignore') state.people = verb === 'add' ? [...state.people, ...ids] : verb === 'remove' ? state.people.filter(id => !ids.includes(id)) : state.people;
fs.writeFileSync(file, JSON.stringify(state));
console.log(JSON.stringify({ allowed: state.people, reach: 'connection', can_approve: true, restart: false, note: 'The guild has a list too.' }));
`;
  function scripted(channelConfig: object = {}, mode?: string, accessScript: unknown = 'bin/access.ts') {
    const f = unmanagedChannel();
    const root = path.dirname(f.guide);
    for (const folder of ['.claude-plugin', 'bin']) fs.mkdirSync(path.join(root, folder));
    fs.writeFileSync(path.join(root, '.claude-plugin', 'hermit-meta.json'), JSON.stringify({ channel: { access_script: accessScript } }));
    fs.writeFileSync(path.join(root, 'bin', 'access.ts'), SCRIPT);
    fs.writeFileSync(path.join(f.channelDir, 'list.json'), JSON.stringify({ mode, people: ['@alice:example.org', '@carol:example.org'] }));
    const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
    Object.assign(config.channels.teamchat, { operators: ['@alice:example.org'], allowed_users: ['@alice:example.org', '@carol:example.org'] }, channelConfig);
    fs.writeFileSync(f.configFile, JSON.stringify(config));
    const people = () => JSON.parse(fs.readFileSync(path.join(f.channelDir, 'list.json'), 'utf8')).people;
    const allowed = () => JSON.parse(fs.readFileSync(f.configFile, 'utf8')).channels.teamchat.allowed_users;
    const log = path.join(f.channelDir, 'calls.log');
    const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
    const ask = async (...args: string[]) => JSON.parse((await f.run(args[0], args.slice(1))).stdout);
    return { ...f, root, people, allowed, calls, ask };
  }
  const facts = { reach: 'connection', can_approve: true, restart: false, note: 'The guild has a list too.' };

  test('show reads the list for one chat', async () => {
    const f = scripted();
    expect(await f.ask('show', room)).toEqual({ channel: 'teamchat', chat_id: room,
      allowFrom: ['@alice:example.org', '@carol:example.org'], ...facts });
    expect(f.calls()).toEqual([{ verb: 'show', chat: room, ids: [], cwd: path.dirname(f.dir), env: expect.any(Array) }]);
    expect(f.calls()[0].env).not.toContain('AGENT_DIR');
    expect(await f.ask('show')).toEqual({ error: 'chat_required' });
  });

  test('add lets a person in on both lists, and a repeat changes nothing', async () => {
    const f = scripted();
    const args = ['group-allow', room, '--add', '@bob:example.org,@carol:example.org'];
    expect(await f.ask(...args)).toEqual({ changed: true, channel: 'teamchat', chat_id: room, added: ['@bob:example.org'], removed: [],
      allowFrom: ['@alice:example.org', '@carol:example.org', '@bob:example.org'], ...facts });
    expect(f.allowed()).toEqual(['@alice:example.org', '@carol:example.org', '@bob:example.org']);
    expect(rows(f.dir).map(row => [row.actor, row.target])).toEqual([
      ['channel-access', 'teamchat/access_script'], ['channel-access', 'config.json']]);
    expect(await f.ask(...args)).toMatchObject({ changed: false });
  });

  test('add names a person only the agent list was missing, and creates no agent list', async () => {
    const f = scripted({ allowed_users: ['@alice:example.org'] });
    expect(await f.ask('group-allow', room, '--add', '@carol:example.org')).toMatchObject({ changed: true, added: ['@carol:example.org'] });
    expect(f.calls().map(call => call.verb)).toEqual(['show']);
    const open = scripted({ allowed_users: undefined });
    expect(await open.ask('group-allow', room, '--add', '@bob:example.org')).toMatchObject({ changed: true });
    expect(open.allowed()).toBeUndefined();
  });

  test('remove changes only the plugin list', async () => {
    const f = scripted();
    expect(await f.ask('group-allow', room, '--remove', '@carol:example.org')).toMatchObject({ changed: true, added: [],
      removed: ['@carol:example.org'], allowFrom: ['@alice:example.org'] });
    expect(f.allowed()).toContain('@carol:example.org');
    expect(await f.ask('group-allow', room, '--remove', '@carol:example.org')).toMatchObject({ changed: false });
  });

  test('a named admin, the last person and an empty agent list are refused before any change', async () => {
    const f = scripted();
    expect(await f.ask('group-allow', room, '--remove', '@alice:example.org')).toEqual({ error: 'named_admin' });
    const unnamed = scripted({ operators: [] });
    expect(await unnamed.ask('group-allow', room, '--remove', '@alice:example.org,@carol:example.org')).toEqual({ error: 'last_sender' });
    const closed = scripted({ allowed_users: [] });
    expect(await closed.ask('group-allow', room, '--add', '@bob:example.org')).toEqual({ error: 'agent_list_empty' });
    for (const g of [f, unnamed, closed]) {
      expect(g.people()).toEqual(['@alice:example.org', '@carol:example.org']);
      expect(rows(g.dir)).toEqual([]);
    }
  });

  test('the last person on both lists stays when the lists differ', async () => {
    const f = scripted({ allowed_users: ['@alice:example.org', '@carol:example.org'] });
    fs.writeFileSync(path.join(f.channelDir, 'list.json'), JSON.stringify({ people: ['@carol:example.org', '@dave:example.org'] }));
    expect(await f.ask('group-allow', room, '--remove', '@carol:example.org')).toEqual({ error: 'last_sender' });
    expect(f.people()).toEqual(['@carol:example.org', '@dave:example.org']);
    expect(await f.ask('group-allow', room, '--remove', '@dave:example.org')).toMatchObject({ changed: true, removed: ['@dave:example.org'] });
  });

  for (const [mode, answer] of [
    ['refuse', { status: 'refused', reason: 'managed_elsewhere', detail: 'Ask the team owner.' }],
    ['crash', { error: 'access_script_failed:disk_full' }],
    ['garbage', { error: 'access_script_invalid' }],
    ['ignore', { error: 'access_not_applied' }],
  ] as const) {
    test(`a script that answers with ${mode} never reads as done`, async () => {
      const f = scripted({}, mode);
      expect(await f.ask('group-allow', room, '--add', '@bob:example.org')).toEqual(answer);
      expect(f.allowed()).not.toContain('@bob:example.org');
      expect(rows(f.dir)).toEqual([]);
    });
  }

  test('an add that loses another requested person is not reported as done', async () => {
    const f = scripted({ allowed_users: ['@alice:example.org'] }, 'drop');
    expect(await f.ask('group-allow', room, '--add', '@bob:example.org,@carol:example.org')).toEqual({ error: 'access_not_applied' });
    expect(f.allowed()).toEqual(['@alice:example.org']);
  });

  test('a failed agent list write says so, and a repeat finishes it', async () => {
    const f = scripted();
    const result = await f.run('group-allow', [room, '--add', '@bob:example.org'], blockConfigWrite(f.configFile));
    expect(JSON.parse(result.stdout)).toEqual({ error: 'partial_access_written' });
    expect(f.people()).toContain('@bob:example.org');
    expect(await f.ask('group-allow', room, '--add', '@bob:example.org')).toMatchObject({ changed: true, added: ['@bob:example.org'] });
    expect(f.allowed()).toContain('@bob:example.org');
  });

  test('a script outside the plugin does not run', async () => {
    const f = scripted({}, undefined, '../outside.ts');
    fs.writeFileSync(path.join(path.dirname(f.root), 'outside.ts'), SCRIPT);
    expect(await f.ask('show', room)).toEqual({ error: 'access_script_unusable:outside-plugin' });
    expect(f.calls()).toEqual([]);
  });

  test('IDs the command line cannot carry are refused', async () => {
    const f = scripted();
    for (const id of ['', '@bob:example.org,', 'two words', 'new\nline', 'x'.repeat(257)]) {
      expect(await f.ask('group-allow', room, '--add', id)).toEqual({ error: 'invalid_id' });
    }
    for (const args of [['--add'], ['--mention', 'yes'], []]) {
      expect(await f.ask('group-allow', room, ...args)).toEqual({ error: 'invalid_options' });
    }
    expect(f.calls()).toEqual([]);
  });

  test('the other verbs point at the ones the script serves', async () => {
    const f = scripted();
    for (const args of [['group-remove', room], ['unpair', '@carol:example.org'], ['group-allow', room, '--open']]) {
      expect(await f.ask(...args)).toEqual({ error: 'plugin_access_script', note: expect.stringContaining('group-allow <channel> <chat> --add|--remove'),
        state_dir: f.channelDir });
    }
    expect(f.calls()).toEqual([]);
  });
});
