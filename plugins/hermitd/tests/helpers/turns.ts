import fs from 'node:fs';

/** Stamps every unstamped channel message in a transcript as Claude Code does when the channel delivers it. */
export function deliverChannelMessages(transcript: unknown): void {
  if (typeof transcript !== 'string' || !fs.existsSync(transcript)) return;
  const text = fs.readFileSync(transcript, 'utf8');
  const stamped = text.split('\n').map(line => {
    if (!line.includes('<channel')) return line;
    let entry: any;
    try { entry = JSON.parse(line); } catch { return line; }
    if (entry.type !== 'user' || entry.origin || typeof entry.message?.content !== 'string' || !/^\s*<channel\s/.test(entry.message.content)) return line;
    return JSON.stringify({ ...entry, origin: { kind: 'channel' } });
  }).join('\n');
  if (stamped !== text) fs.writeFileSync(transcript, stamped);
}
