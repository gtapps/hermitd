// Which attachments of a channel message are audio, from what its tag says about them.

import { envelopeAttr, type ChannelEnvelope } from './channel-envelope';

const AUDIO_EXT = 'ogg|oga|opus|mp3|m4a|mpga|wav|webm|aac|flac|caf';
/** What transcribe.ts takes: a note can also come as .mp4 or .mpeg. */
export const TRANSCRIBABLE = new RegExp(`\\.(${AUDIO_EXT}|mp4|mpeg)$`, 'i');
const AUDIO = new RegExp(`\\.(${AUDIO_EXT})$`, 'i');

/** A type names itself only when the channel sent one; a bare .mp4 or .mpeg is a video. */
export function isAudio(name: string, type?: string | null): boolean {
  if (/^(audio|video|image)\//.test(type ?? '')) return type!.startsWith('audio/');
  return AUDIO.test(name);
}

/** How many audio files a message carries: Discord `attachments`, Telegram `attachment_*`, the relay's `attachment_names`. */
export function audioCount(env: ChannelEnvelope): number {
  const attr = (name: string) => envelopeAttr(env, name) ?? '';
  if (['voice', 'audio'].includes(attr('attachment_kind')) || isAudio(attr('attachment_name'), attr('attachment_mime'))) return 1;
  const listed = [...attr('attachments').matchAll(/(?:^|; )(.*?) \(([^()]*), \d+KB\)/g)].filter(([, name, type]) => isAudio(name, type));
  return listed.length + attr('attachment_names').split(',').filter(name => isAudio(name)).length;
}
