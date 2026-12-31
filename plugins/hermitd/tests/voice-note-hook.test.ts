// scripts/voice-note-hook.ts as Claude Code runs it: a download tool's result on stdin, the
// session's transcript on disk, engines and chat platforms as local stand-ins.
//
// Usage: bun run test hermitd -- tests/voice-note-hook.test.ts   (from the repo root)

import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { pinFixtureScript } from './helpers/script-pins';
import { upgraded } from './helpers/access';
import { rows } from '../scripts/lib/channel-log';
import { downloadedFiles } from '../scripts/voice-note-hook';

type Json = any;
const DISCORD = 'source="plugin:discord:discord" chat_id="C1" message_id="M1" user="Ana" user_id="1"';
const VOICE = `${DISCORD} attachment_count="1" attachments="voice-message.ogg (audio/ogg, 18KB)"`;
const tag = (attrs: string, body = '(attachment)') => `<channel ${attrs}>\n${body}\n</channel>`;
const delivered = (text: string) => ({ type: 'user', origin: { kind: 'channel' }, message: { role: 'user', content: text } });
const queued = (text: string) => ({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'channel' }, prompt: text } });

/** An agent with a Discord bot whose built-in engine (stand-ins for nemo-speech and ffmpeg) says what the audio file holds. */
async function withAgent(fn: (a: Awaited<ReturnType<typeof agent>>) => Promise<void>, config: Json = {}) {
  const a = agent(config);
  try { await fn(a); } finally { a.close(); }
}
function agent(config: Json) {
  const wd = setupWorkdir();
  const root = path.join(wd.dir, 'my agent'); // a space, as project paths have
  fs.cpSync(path.join(wd.dir, '.hermit'), path.join(root, '.hermit'), { recursive: true });
  const at = (...p: string[]) => path.join(root, ...p);
  const exe = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const posts: { chat: string; text: string; thread?: string }[] = [];
  let failAfter = Infinity;
  const server = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json().catch(() => ({})) as Json;
    if (!(body.content ?? body.text)) return Response.json({ id: 'C1' }); // a chat lookup
    if (posts.length >= failAfter) return Response.json({ message: 'no' }, { status: 403 });
    posts.push({ chat: body.chat_id ?? /channels\/([^/]+)/.exec(req.url)?.[1] ?? '', text: body.content ?? body.text, thread: body.message_thread_id });
    return Response.json({ ok: true, id: '1', result: { message_id: 1 } });
  } });
  const inbox = (channel: string) => at('.claude.local/channels', channel, 'inbox');
  for (const [channel, key] of [['discord', 'DISCORD_BOT_TOKEN'], ['telegram', 'TELEGRAM_BOT_TOKEN']]) {
    fs.mkdirSync(inbox(channel), { recursive: true });
    fs.writeFileSync(path.join(inbox(channel), '..', '.env'), `${key}=x\n`);
  }
  fs.writeFileSync(at('.hermit/config.json'), JSON.stringify(upgraded({
    ...config, channels: { discord: { enabled: true, allowed_users: ['1'] }, telegram: { enabled: true, allowed_users: ['1'] }, ...config.channels },
  })));
  exe(at('bin/ffmpeg'), 'while [ $# -gt 1 ]; do [ "$1" = -i ] && in=$2; shift; done; cp "$in" "$1"');
  exe(at('bin/nemo-speech'), `[ "$1" = pull ] && exit 0; echo run >> '${at('engine-runs')}'; cat "$3"`);
  const env = {
    PATH: `${at('bin')}:${process.env.PATH}`, GROQ_API_KEY: '', OPENAI_API_KEY: '', AGENT_DIR: at('.hermit'),
    DISCORD_STATE_DIR: '', TELEGRAM_STATE_DIR: '',
    HERMIT_DISCORD_API_URL: `http://127.0.0.1:${server.port}`, HERMIT_TELEGRAM_API_URL: `http://127.0.0.1:${server.port}`,
  };
  const session = at('session.jsonl');
  fs.writeFileSync(session, '');
  let clips = 0;
  const a = {
    root, at, exe, posts, env,
    close: () => { server.stop(true); wd.cleanup(); },
    refusePostsAfter: (n: number) => { failAfter = n; },
    engineRuns: () => fs.existsSync(at('engine-runs')) ? fs.readFileSync(at('engine-runs'), 'utf8').trim().split('\n').length : 0,
    log: () => rows(at('.hermit')).rows.map((row: Json) => row.text),
    /** A message reaches the agent: the prompt hook logs it and the session records it. */
    receive: async (text: string, entry: (text: string) => Json = delivered) => {
      await runScript('user-prompt-pipeline.ts', { stdin: JSON.stringify({ prompt: text }), cwd: root, env });
      fs.appendFileSync(session, JSON.stringify(entry(text)) + '\n');
    },
    clip: (words: string, channel = 'discord', ext = 'ogg') => {
      fs.mkdirSync(inbox(channel), { recursive: true });
      const file = path.join(inbox(channel), `${++clips}-note.${ext}`);
      fs.writeFileSync(file, words);
      return file;
    },
    /** The download tool ran: what the hook hands the model, '' for nothing. */
    downloaded: async (input: Json, text: string, tool = 'mcp__plugin_discord_discord__download_attachment') => {
      const r = await runScript('voice-note-hook.ts', { cwd: root, env, stdin: JSON.stringify({
        hook_event_name: 'PostToolUse', session_id: 's', transcript_path: session, tool_name: tool, tool_input: input, tool_response: [{ type: 'text', text }],
      }) });
      expect({ exitCode: r.exitCode, stderr: r.stderr }).toEqual({ exitCode: 0, stderr: '' });
      return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext as string : '';
    },
    discord: (...files: string[]) => a.downloaded({ chat_id: 'C1', message_id: 'M1' },
      `downloaded ${files.length} attachment(s):\n${files.map(file => `  ${file}  (voice-message.ogg, audio/ogg, 18KB)`).join('\n')}`),
    script: async (file: string) => JSON.parse((await runScript('transcribe.ts', { cwd: root, env,
      args: ['--file', file, '--channel', 'discord', '--chat', 'C1', '--message-id', 'M1'] })).stdout),
    engine: (body: string) => { exe(at('.hermit/transcribe'), body); pinFixtureScript(root, '.hermit/transcribe', 'check'); },
  };
  return a;
}

test('a voice note is saved and posted once, also when the agent transcribes it again', () => withAgent(async a => {
  await a.receive(tag(VOICE));
  expect(a.log()).toEqual(['(attachment)\n🎙️ (no transcript)']);
  const file = a.clip('buy kumquats');
  const told = await a.discord(file);
  expect(told).toContain('do not run any transcription for it');
  expect(told).toContain('posted in the chat, so do not quote it');
  expect(told).toEndWith('\nbuy kumquats');
  expect(a.log()).toEqual(['(attachment)\n🎙️ "buy kumquats"']);
  expect(a.posts).toEqual([{ chat: 'C1', text: '🎙️ "buy kumquats"', thread: undefined }]);

  expect(await a.script(file)).toMatchObject({ status: 'ok', transcript: 'buy kumquats', recorded: true, echo: 'earlier' });
  expect(await a.discord(a.clip('buy kumquats'))).toContain('do not quote it');
  await a.receive(tag(VOICE)); // the channel delivers the message again
  expect(await a.discord(file)).toContain('do not quote it');
  expect(a.posts).toHaveLength(1);
  expect(a.engineRuns()).toBe(1);
  expect(a.log()[0]).toBe('(attachment)\n🎙️ "buy kumquats"');
}));

test('each file of one message is transcribed, and other attachments are left alone', () => withAgent(async a => {
  await a.receive(tag(`${DISCORD} attachments="one.ogg (audio/ogg, 1KB); clip.mp4 (video/mp4, 9KB); song (1).mp3 (audio/mpeg, 2KB)"`));
  expect(a.log()[0]).toBe('(attachment)\n🎙️ (no transcript)\n🎙️ (no transcript)');
  const [one, two] = [a.clip('first'), a.clip('second', 'discord', 'mp3')];
  const text = `downloaded 3 attachment(s):\n  ${one}  (one.ogg, audio/ogg, 1KB)\n  ${a.clip('film', 'discord', 'mp4')}  (clip.mp4, video/mp4, 9KB)\n  ${two}  (song (1).mp3, audio/mpeg, 2KB)`;
  const told = await a.downloaded({ chat_id: 'C1', message_id: 'M1' }, text);
  expect(told.split('\n\n').map(part => part.split('\n')[1])).toEqual(['first', 'second']);
  expect(a.log()[0]).toBe('(attachment)\n🎙️ "first"\n🎙️ "second"');
  await a.script(two);
  expect(a.posts.map(post => post.text)).toEqual(['🎙️ "first"', '🎙️ "second"']);
}));

test('two notes in two chats keep their own chat, the queued one too', () => withAgent(async a => {
  await a.receive(tag(VOICE));
  await a.receive(tag(VOICE.replace('C1', 'C2').replace('M1', 'M2')), queued);
  const line = (file: string) => `downloaded 1 attachment(s):\n  ${file}  (voice-message.ogg, audio/ogg, 18KB)`;
  await a.downloaded({ chat_id: 'C2', message_id: 'M2' }, line(a.clip('from two')));
  await a.downloaded({ chat_id: 'C1', message_id: 'M1' }, line(a.clip('from one')));
  expect(a.posts.map(({ chat, text }) => [chat, text])).toEqual([['C2', '🎙️ "from two"'], ['C1', '🎙️ "from one"']]);
}, { knowledge: { channel_log_enabled: false } })); // so the session alone says which message it was

test('Telegram: the note is found by its file id', () => withAgent(async a => {
  await a.receive(tag('source="plugin:telegram:telegram" chat_id="7" message_id="9" user="ana" user_id="1" attachment_kind="voice" attachment_file_id="F1" attachment_mime="audio/ogg"', '(voice message)'));
  const told = await a.downloaded({ file_id: 'F1' }, a.clip('olá', 'telegram', 'oga'), 'mcp__plugin_telegram_telegram__download_attachment');
  expect(told).toContain('olá');
  expect(a.posts).toEqual([{ chat: '7', text: '🎙️ "olá"', thread: undefined }]);
  expect(a.log()).toEqual(['(voice message)\n🎙️ "olá"']);

  // The same recording forwarded to another chat: nothing says which one was downloaded, so nothing is posted.
  await a.receive(tag('source="plugin:telegram:telegram" chat_id="8" message_id="3" user="ana" user_id="1" attachment_kind="voice" attachment_file_id="F1" attachment_mime="audio/ogg"', '(voice message)'));
  expect(await a.downloaded({ file_id: 'F1' }, a.clip('olá', 'telegram', 'oga'), 'mcp__plugin_telegram_telegram__download_attachment')).toBe('');
  expect(a.posts).toHaveLength(1);
}));

const RELAY = { relay: { enabled: true, allowed_users: ['1'], plugin: 'relay', marketplace: 'x', send_script: '.hermit/send', attributes: { thread_id: 'thread_id' } } };
for (const logged of [true, false]) {
  test(`the relay: found by attachment id and posted in its thread, log ${logged ? 'on' : 'off'}`, () => withAgent(async a => {
    a.exe(a.at('.hermit/send'), `{ echo "$HERMIT_CHAT_ID $HERMIT_THREAD_ID"; cat; } >> '${a.at('sent')}'`);
    pinFixtureScript(a.root, '.hermit/send', 'send');
    await a.receive(tag('source="plugin:relay:relay" chat_id="R" message_id="5" user="ana" user_id="1" thread_id="T9" attachment_ids="0.a,0.b" attachment_names="x.png,note.webm"'));
    const tool = 'mcp__plugin_relay_relay__download_attachment';
    expect(await a.downloaded({ attachment_id: '0.b' }, a.clip('in a thread', 'relay', 'webm'), tool)).toContain('in a thread');
    expect(fs.readFileSync(a.at('sent'), 'utf8').trim()).toBe('R T9\n🎙️ "in a thread"');
    expect(await a.downloaded({ attachment_id: '0.b' }, 'unknown attachment_id', tool)).toBe('');
    fs.rmSync(a.at('sent'));
    await runScript('transcribe.ts', { cwd: a.root, env: a.env,
      args: ['--file', a.clip('by hand', 'relay', 'webm'), '--channel', 'relay', '--chat', 'R', '--message-id', 'new', '--thread', 'T9'] });
    expect(fs.readFileSync(a.at('sent'), 'utf8').trim()).toBe('R T9\n🎙️ "by hand"');
  }, { channels: RELAY, knowledge: { channel_log_enabled: logged } }));
}

describe('what a lab turned off stays off', () => {
  test('posting off: saved, and the agent does not quote it', () => withAgent(async a => {
    await a.receive(tag(VOICE));
    expect(await a.discord(a.clip('quiet'))).toContain('turned off here, so do not quote it');
    expect(a.posts).toEqual([]);
    expect(a.log()).toEqual(['(attachment)\n🎙️ "quiet"']);
  }, { transcription: { echo: false } }));
  test('log off: posted, nothing saved', () => withAgent(async a => {
    await a.receive(tag(VOICE));
    await a.discord(a.clip('unlogged'));
    expect(a.posts).toHaveLength(1);
    expect(a.log()).toEqual([]);
  }, { channels: { discord: { enabled: true, allowed_users: ['1'], log_chats: false } } }));
  test('transcription off: no marker, no engine, no words', () => withAgent(async a => {
    await a.receive(tag(VOICE));
    expect(await a.discord(a.clip('ignored'))).toBe('');
    expect([a.log(), a.posts, a.engineRuns()]).toEqual([['(attachment)'], [], 0]);
  }, { transcription: { enabled: false } }));
});

describe('when there is nothing to show', () => {
  test('silence and a failed run leave the marker and say what to do', () => withAgent(async a => {
    await a.receive(tag(VOICE));
    expect(await a.discord(a.clip(' '))).toContain('No words were heard');
    a.exe(a.at('bin/nemo-speech'), 'exit 3');
    expect(await a.discord(a.clip('x'))).toContain('could not be transcribed');
    expect(a.log()).toEqual(['(attachment)\n🎙️ (no transcript)']);
    expect(a.posts).toEqual([]);
  }));
  test('audio in a format no engine takes is reported', () => withAgent(async a => {
    await a.receive(tag(VOICE.replace('voice-message.ogg (audio/ogg', 'x.aiff (audio/aiff')));
    const text = `  ${a.clip('x', 'discord', 'aiff')}  (x.aiff, audio/aiff, 18KB)`;
    expect(await a.downloaded({ chat_id: 'C1', message_id: 'M1' }, text)).toContain('could not be transcribed (unsupported_audio_extension)');
  }));
  test('a refused post is quoted by the agent, a half-posted one is not', () => withAgent(async a => {
    await a.receive(tag(VOICE));
    a.refusePostsAfter(0);
    expect(await a.discord(a.clip('unposted'))).toContain('start your reply with 🎙️');
    a.refusePostsAfter(1);
    await a.receive(tag(VOICE.replace('M1', 'M2')));
    const told = await a.downloaded({ chat_id: 'C1', message_id: 'M2' }, `  ${a.clip('long words '.repeat(400))}  (v.ogg, audio/ogg, 9KB)`);
    expect(told).toContain('the first part of it is posted in the chat, so do not quote it');
    expect(a.posts).toHaveLength(1);
  }));
});

describe('which downloads count', () => {
  test('after a restart the note is found in the log', () => withAgent(async a => {
    await a.receive(tag(VOICE));
    fs.writeFileSync(a.at('session.jsonl'), '');
    expect(await a.discord(a.clip('after the restart'))).toContain('after the restart');
    expect(a.posts).toHaveLength(1);
  }));
  test('a message nobody delivered, a stranger, a passive chat and quoted text do not', () => withAgent(async a => {
    expect(await a.discord(a.clip('unknown'))).toBe('');
    // The words of a tag in a typed prompt or a tool result are not a delivery.
    fs.appendFileSync(a.at('session.jsonl'), JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { content: tag(VOICE) } }) + '\n');
    expect(await a.discord(a.clip('typed'))).toBe('');
    fs.appendFileSync(a.at('session.jsonl'), JSON.stringify(delivered(tag(VOICE.replace('user_id="1"', 'user_id="66"')))) + '\n');
    expect(await a.discord(a.clip('stranger'))).toBe('');
    await a.receive(tag(VOICE.replace('C1', 'P1')));
    fs.writeFileSync(a.at('session.jsonl'), '');
    expect(await a.downloaded({ chat_id: 'P1', message_id: 'M1' }, `  ${a.clip('overheard')}  (v.ogg, audio/ogg, 1KB)`)).toBe('');
    expect([a.posts, a.engineRuns()]).toEqual([[], 0]);
    expect(a.log()).toEqual(['(attachment)\n🎙️ (no transcript)']);
  }, { channels: { discord: { enabled: true, allowed_users: ['1'], passive_chats: ['P1'] } } }));
});

describe('the lab\'s own engine', () => {
  test('it is the only one, and its text is saved and posted like any other', () => withAgent(async a => {
    a.engine('echo "own: $(cat "$1")"; echo "in $PWD for $HERMIT_DIR"; echo "$GROQ_API_KEY$DISCORD_BOT_TOKEN"');
    await a.receive(tag(VOICE));
    await a.discord(a.clip('hello'));
    expect(a.posts[0].text).toBe(`🎙️ "own: hello\nin ${fs.realpathSync(a.root)} for ${a.at('.hermit')}"`);
    expect(a.log()[0]).toContain('own: hello');
    expect(a.engineRuns()).toBe(0);
  }));
  test('a failure, silence or an unreviewed change never falls back to another engine', () => withAgent(async a => {
    await a.receive(tag(VOICE));
    a.engine('exit 4');
    expect(await a.discord(a.clip('x'))).toContain('own_engine_failed:exit:4');
    a.engine('exit 0');
    expect(await a.discord(a.clip('x'))).toContain('No words were heard');
    a.exe(a.at('.hermit/transcribe'), 'echo changed');
    expect(await a.discord(a.clip('x'))).toContain('not the approved text');
    fs.rmSync(a.at('.hermit/transcribe'));
    fs.symlinkSync('/nowhere', a.at('.hermit/transcribe'));
    expect(await a.discord(a.clip('x'))).toContain('not the approved text');
    expect([a.posts, a.engineRuns()]).toEqual([[], 0]);
    fs.rmSync(a.at('.hermit/transcribe'));
    expect(await a.discord(a.clip('built in again'))).toContain('built in again');
  }));
});

test('downloaded files are read from the shapes the channel tools return', () => {
  expect(downloadedFiles([{ type: 'text', text: '/a b/n.oga' }])).toEqual([{ file: '/a b/n.oga', type: undefined }]);
  expect(downloadedFiles({ content: [{ type: 'text', text: 'downloaded 1 attachment(s):\n  /a b/n.ogg  (x (2).ogg, audio/ogg, 3KB)' }] })).toEqual([{ file: '/a b/n.ogg', type: 'audio/ogg' }]);
  for (const nothing of ['message has no attachments', 'unknown attachment_id', undefined, null]) expect(downloadedFiles(nothing)).toEqual([]);
});
