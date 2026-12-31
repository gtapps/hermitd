#!/usr/bin/env bun
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hermitDir } from './lib/cc-compat';
import { readConfigOrNull, readSettledConfig } from './lib/config-read';
import { getEnabledChannels } from './lib/channel-config';
import { channelStateDir } from './lib/channel-token';
import { enrichInbound, inboundRow, savedTranscript } from './lib/channel-log';
import { sendToChannel } from './lib/channel-send';
import { loadMessages } from './lib/messages';
import { isContainer } from './lib/container';
import { operatorScriptEnv, spawnScript } from './lib/routines/gate';
import { TRANSCRIBABLE } from './lib/voice-note';
import { TRANSCRIPTION_PINS } from './lib/transcription-pins';
import { ensureModels, installedEngine, installEngine, missingCpuFlags, ownEngine, processFailureDetail, remaining, transcriptionDir, TRANSCRIPTION_MODEL, unsupportedCpuReason, type EngineOptions } from './lib/transcription';

const STREAM_THRESHOLD_SECONDS = 30;

export function normalizeLanguage(value?: string): string | undefined {
  return value?.match(/^([a-z]{2})(?:[-_][a-z]{2})?$/i)?.[1].toLowerCase();
}
export function wavDurationSeconds(wavPath: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(wavPath, 'r');
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 44) return undefined;
    const riff = Buffer.alloc(12);
    if (fs.readSync(fd, riff, 0, 12, 0) !== 12) return undefined;
    if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE') return undefined;
    let byteRate = 0;
    let dataBytes: number | undefined;
    const chunk = Buffer.alloc(8);
    for (let offset = 12, steps = 0; offset + 8 <= fileSize && steps < 64; steps++) {
      if (fs.readSync(fd, chunk, 0, 8, offset) !== 8) break;
      const id = chunk.toString('ascii', 0, 4);
      const size = chunk.readUInt32LE(4);
      const body = offset + 8;
      if (id === 'fmt ' && size >= 16 && body + 12 <= fileSize) {
        const fmt = Buffer.alloc(12);
        if (fs.readSync(fd, fmt, 0, 12, body) === 12) byteRate = fmt.readUInt32LE(8);
      } else if (id === 'data') {
        dataBytes = size === 0xffffffff || body + size > fileSize ? fileSize - body : size;
        if (byteRate > 0) return dataBytes / byteRate;
      }
      const next = body + size + (size % 2);
      if (next <= offset) break;
      offset = next;
    }
    return byteRate > 0 && dataBytes !== undefined ? dataBytes / byteRate : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}
interface Options {
  dir?: string;
  deadline?: number;
  /** The message's thread, for a chat with the log off. */
  thread?: string | null;
  which?: (name: string) => string | null;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  run?: (argv: string[], options: { env: Record<string, string>; timeout: number }) => { exitCode: number | null; signalCode?: string | number | null; stdout: string; stderr: string };
  install?: typeof installEngine;
  models?: typeof ensureModels;
  send?: typeof sendToChannel;
  container?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  cpuFlags?: Iterable<string> | null;
}
/** What the chat got: `partial` is the first parts of a long one, `earlier` a note that was handled before. */
type Echo = 'sent' | 'off' | 'failed' | 'unsupported' | 'partial' | 'earlier';
export type Result = { status: 'disabled' | 'empty'; path: string }
  | { status: 'unavailable'; reason: string; path: string }
  | { status: 'ok'; transcript: string; provider: string; recorded: boolean; echo: Echo }
  | { status: 'ready' | 'disabled' }
  | { error: string };
function parse(argv: string[]): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--prepare') { args.prepare = true; continue; }
    if (!['--file', '--channel', '--chat', '--message-id', '--language'].includes(name) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('invalid_arguments');
    if (name in args) throw new Error('duplicate_argument');
    args[name] = argv[++i];
  }
  return args;
}
function trustedFile(dir: string, config: any, file: string, channel: string, unreadable: boolean): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(channel) || (!unreadable && !getEnabledChannels(config).includes(channel))) throw new Error('channel_not_enabled');
  const name = path.basename(file).toLowerCase();
  if (name.startsWith('.env') || /\.(pem|key)$/.test(name)) throw new Error('forbidden_attachment_name');
  if (!TRANSCRIBABLE.test(name)) throw new Error('unsupported_audio_extension');
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('attachment_not_regular_file');
  const root = fs.realpathSync(channelStateDir(dir, channel, config.channels[channel]));
  const real = fs.realpathSync(file);
  const rel = path.relative(root, real);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('attachment_outside_channel_state');
  return real;
}
export async function transcribe(argv: string[], options: Options = {}): Promise<{ result: Result; exitCode: number }> {
  const dir = options.dir ?? hermitDir();
  const deadline = options.deadline ?? Date.now() + 540_000;
  const raw = readConfigOrNull(dir);
  const config = readSettledConfig(dir);
  let args: Record<string, string | boolean>;
  let file = '';
  let channel = '';
  let chat = '';
  let messageId = '';
  try {
    args = parse(argv);
    if (!args.prepare) {
      if (!['--file', '--channel', '--chat', '--message-id'].every(key => typeof args[key] === 'string')) throw new Error('missing_arguments');
      channel = args['--channel'] as string;
      chat = args['--chat'] as string;
      messageId = args['--message-id'] as string;
      file = trustedFile(dir, config, args['--file'] as string, channel, raw === null);
    }
  } catch (error) { return { result: { error: error instanceof Error ? error.message : String(error) }, exitCode: 1 }; }
  const finish = (result: Result) => ({ result, exitCode: 0 });
  if (raw === null || config.transcription.enabled === false) return finish(args.prepare ? { status: 'disabled' } : { status: 'disabled', path: file });
  const note = { source: channel, chat_id: chat, message_id: messageId };
  const earlier = (transcript: string) => finish({ status: 'ok', transcript, provider: 'log', recorded: true, echo: 'earlier' });
  const saved = args.prepare ? null : savedTranscript(inboundRow(dir, note));
  if (saved) return earlier(saved);
  const own = ownEngine(dir);
  if (own?.held) return finish({ status: 'unavailable', reason: own.held, path: file });
  if (own && args.prepare) return finish({ status: 'ready' });
  const language = normalizeLanguage((args['--language'] as string | undefined) ?? config.language ?? undefined);
  const which = options.which ?? (name => Bun.which(name));
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const engineOptions: EngineOptions = { projectRoot: path.dirname(dir), deadline, which, fetch: options.fetch, platform, arch, cpuFlags: options.cpuFlags };
  const env = options.env ?? process.env;
  const childEnv = Object.fromEntries(['PATH', 'HOME', 'LANG'].flatMap(key => env[key] === undefined ? [] : [[key, env[key]!]]));
  childEnv.NEMO_SPEECH_MODEL_DIR = path.join(transcriptionDir(engineOptions.projectRoot), 'models');
  const run = (command: string[], limit?: number) => {
    const timeout = remaining(deadline, limit);
    if (options.run) return options.run(command, { env: childEnv, timeout });
    const child = Bun.spawnSync(command, { env: childEnv, timeout, killSignal: 'SIGKILL', stdout: 'pipe', stderr: 'pipe' });
    return { exitCode: child.exitCode, signalCode: child.signalCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
  };
  let localReason = 'local_engine_unavailable';
  let transcript: string | undefined;
  let provider = 'nemo-speech';
  let temp: string | undefined;
  let wav: string | undefined;
  const convert = (ffmpeg: string) => {
    if (wav) return wav;
    temp ??= fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-transcribe-'));
    const target = path.join(temp, 'note.wav');
    const converted = run([ffmpeg, '-nostdin', '-loglevel', 'error', '-y', '-i', file, '-ar', '16000', '-ac', '1', target]);
    if (converted.exitCode !== 0 || converted.signalCode) throw new Error(`ffmpeg_failed:${processFailureDetail(converted)}`);
    wav = target;
    return wav;
  };
  let ffmpeg: string | null = null;
  let installed: ReturnType<typeof installedEngine> = null;
  try {
    if (own) {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-transcribe-'));
      const text = path.join(temp, 'note.txt');
      // A minute stays for saving and posting.
      const ran = await spawnScript([own.file, file], engineOptions.projectRoot, operatorScriptEnv(dir),
        Math.max(1_000, deadline - Date.now() - 60_000), temp, 'transcribe', text);
      if (!ran.ok) return finish({ status: 'unavailable', reason: `own_engine_failed:${ran.detail}`, path: file });
      transcript = fs.readFileSync(text, 'utf8').trim();
      provider = '.hermit/transcribe';
    } else try {
      remaining(deadline);
      let binary = which('nemo-speech');
      ffmpeg = which('ffmpeg');
      const missingFlags = missingCpuFlags(platform, arch, { cpuFlags: options.cpuFlags });
      if (!binary && missingFlags.length > 0) {
        localReason = `unsupported_cpu:${unsupportedCpuReason(missingFlags)}`;
      } else if (!binary || !ffmpeg) {
        installed = installedEngine(engineOptions.projectRoot, platform, arch);
        // Retry failed refreshes at preparation, not on every voice note.
        const refresh = !binary && installed && installed.version.localeCompare(TRANSCRIPTION_PINS.version, undefined, { numeric: true }) < 0
          && (args.prepare || !fs.existsSync(path.join(transcriptionDir(engineOptions.projectRoot), 'install-error.json')));
        // A container gets ffmpeg from its image; the bundled download is for hosts only.
        if (!ffmpeg && !installed?.ffmpeg && (options.container ?? isContainer())) localReason = 'image_has_no_ffmpeg';
        else if (binary && !ffmpeg && !installed?.ffmpeg && missingFlags.length > 0) localReason = 'ffmpeg_missing';
        else if (refresh || (!binary && !installed) || (platform === 'linux' && !ffmpeg && !installed?.ffmpeg)) {
          // Leave time for the working engine or cloud fallback if the update stalls. macOS never downloads FFmpeg.
          if (refresh && !args.prepare && (platform === 'darwin' || ffmpeg || installed?.ffmpeg)) engineOptions.deadline = Math.min(deadline, Date.now() + 60_000);
          const result = await (options.install ?? installEngine)(engineOptions).catch(error => {
            // Even writing the install error can fail on a read-only cache.
            if (!refresh) throw error;
            return { error: String(error) };
          });
          if ('error' in result) localReason = result.error;
          installed = installedEngine(engineOptions.projectRoot, platform, arch);
        }
        binary ??= installed?.binary ?? null;
        ffmpeg = ffmpeg ?? installed?.ffmpeg ?? null;
      }
      if (args.prepare) {
        if (!binary || localReason === 'image_has_no_ffmpeg' || localReason === 'ffmpeg_missing') {
          return finish({ status: 'unavailable', reason: localReason, path: '' });
        }
        await (options.models ?? ensureModels)(binary, run);
        remaining(deadline);
        if (!ffmpeg) return finish({ status: 'unavailable', reason: localReason === 'local_engine_unavailable' ? 'ffmpeg_missing' : localReason, path: '' });
        return finish({ status: 'ready' });
      }
      if (binary && ffmpeg) {
        // A long pull leaves the cloud fallback its own 60-second window.
        await (options.models ?? ensureModels)(binary, argv => run(argv, Math.max(1_000, deadline - Date.now() - 60_000)));
        const audio = convert(ffmpeg);
        // A concurrent preparation may have replaced the managed engine.
        if (binary === installed?.binary && !fs.existsSync(binary)) {
          binary = installedEngine(engineOptions.projectRoot, platform, arch)?.binary ?? binary;
        }
        const duration = wavDurationSeconds(audio);
        const streaming = duration !== undefined && duration > STREAM_THRESHOLD_SECONDS
          ? ['--stream', '--asr.streaming.rnnt_right_context', '-1']
          : [];
        const recognized = run([
          binary, '--quiet', 'transcribe', audio, '--model', TRANSCRIPTION_MODEL, '--language', 'auto',
          '--device', 'cpu', '--asr.backend.threads', String(Math.min(8, os.availableParallelism())), '--no-warmup',
          ...streaming,
        ]);
        remaining(deadline);
        if (recognized.exitCode !== 0 || recognized.signalCode) throw new Error(`nemo_speech_failed:${processFailureDetail(recognized)}`);
        transcript = recognized.stdout.trim();
      }
    } catch (error) {
      localReason = error instanceof Error ? error.message : String(error);
      if (args.prepare) return finish({ status: 'unavailable', reason: localReason, path: '' });
      // A concurrent install can also remove the model loader or bundled FFmpeg mid-note.
      if (installed && installedEngine(engineOptions.projectRoot, platform, arch)?.dir !== installed.dir) {
        return finish({ status: 'unavailable', reason: localReason, path: file });
      }
    }
    if (transcript === undefined) {
      try {
        const maxBytes = 25 * 1024 * 1024;
        if (fs.statSync(file).size > maxBytes) throw new Error('audio_over_25mb');
        const upload = (env.GROQ_API_KEY || env.OPENAI_API_KEY) && ffmpeg && path.extname(file).toLowerCase() === '.caf'
          ? convert(ffmpeg)
          : file;
        if (upload !== file && fs.statSync(upload).size > maxBytes) throw new Error('audio_over_25mb');
        for (const [key, name, base, model, languageField] of [
          ['GROQ_API_KEY', 'groq', 'https://api.groq.com/openai/v1', 'whisper-large-v3-turbo', 'language'],
          ['OPENAI_API_KEY', 'openai', 'https://api.openai.com/v1', 'gpt-transcribe', 'languages[]'],
        ]) {
          if (!env[key]) continue;
          try {
            const body = new FormData();
            body.set('file', Bun.file(upload), path.basename(upload));
            body.set('model', model);
            if (language) body.set(languageField, language);
            const response = await (options.fetch ?? fetch)(`${base}/audio/transcriptions`, {
              method: 'POST', headers: { Authorization: `Bearer ${env[key]}` }, body,
              signal: AbortSignal.timeout(remaining(deadline, 60_000)),
            });
            if (!response.ok) throw new Error(`${name}_http_${response.status}`);
            const data = await response.json() as { text?: unknown };
            remaining(deadline);
            if (typeof data.text !== 'string') throw new Error(`${name}_transcript_missing`);
            transcript = data.text.trim(); provider = name; break;
          } catch (error) { localReason = error instanceof Error ? error.message : String(error); }
        }
      } catch (error) { localReason = error instanceof Error ? error.message : String(error); }
    }
  } finally { if (temp) fs.rmSync(temp, { recursive: true }); }
  if (transcript === undefined) return finish({ status: 'unavailable', reason: localReason, path: file });
  if (!transcript) return finish({ status: 'empty', path: file });
  const row = enrichInbound(dir, { ...note, transcript });
  if (row.known) return earlier(transcript);
  let echo: Echo = 'off';
  if (config.transcription.echo !== false) {
    try {
      const result = await (options.send ?? sendToChannel)(dir, loadMessages(dir, config.language).t('transcript_echo', { text: transcript }), {
        target: { id: channel, chat_id: chat, thread: row.thread ?? options.thread }, sensitive: true, timeoutMs: remaining(deadline, 60_000),
      });
      if (result.ok) echo = 'sent';
      else if (result.partial) echo = 'partial';
      else if (['unsupported_platform', 'no_send_path'].includes(result.error ?? '')) echo = 'unsupported';
      else echo = 'failed';
    } catch { echo = 'failed'; }
  }
  return finish({ status: 'ok', transcript, provider, recorded: row.ok, echo });
}
if (import.meta.main) {
  try {
    const { result, exitCode } = await transcribe(process.argv.slice(2));
    console.log(JSON.stringify(result));
    process.exitCode = exitCode;
  } catch (error) {
    console.log(JSON.stringify({ status: 'unavailable', reason: error instanceof Error ? error.message : String(error), path: '' }));
  }
}
