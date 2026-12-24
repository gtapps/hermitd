// Delivery of config watch events. Claude Code cuts a long monitor line, cuts a large batch and
// drops notifications that come too fast, without naming the watch (measured on 2.1.358: 500 and
// 3,000 characters, one per 2 s). So every event goes to its watch's file, and what is printed is
// paced and kept small. Events that do not fit are announced under their own watch id, because the
// settings gate reads a wake's chat from that line (lib/trigger-source.ts).

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clip } from './sanitize';

const LINE_MAX = 500;
const PRINT_MAX = 2000;
const FILE_MAX = 1024 * 1024;
const STORED_LINE_MAX = FILE_MAX / 4;

export interface EventTiming { settle: number; gap: number; maxGap: number }
interface Pending {
  description: string;
  /** Texts as printed, only while they could still fit in one print. */
  texts: string[];
  size: number;
  /** First event in short form, for when the rest does not fit. */
  first: string;
  count: number;
  since: number;
  /** Some of these events are not in the files, or only in part. */
  partial: boolean;
  /** The older file holds some of these events, so the next rotation loses them. */
  rotated: boolean;
}
interface Queue { pending: Pending | null; next: number; gap: number }

const cut = (text: string, max: number) => text.length <= max ? text : `${clip(text, max - 1)}…`;
/** An id is free text in config, so it is encoded before it names a file, and a long one is shortened. */
function fileName(id: string): string {
  const name = encodeURIComponent(id.toWellFormed());
  return `${name.length <= 60 ? name : `${name.slice(0, 40)}-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`}.log`;
}

export function heldLine(id: string, description: string, count: number, since: number, file: string, partial: boolean): string {
  const rest = `${count} event(s) since ${new Date(since).toISOString()}, not shown in full here`
    + (partial ? ` and not all saved. Read what is left in ${file}, or check the source.` : `. Read them in ${file}`);
  const line = (shown: string) => `WATCH_EVENT [hermit-watch:${id}] (${shown}) ${rest}`;
  return line(cut(description, Math.max(1, Math.min(80, LINE_MAX - line('').length))));
}

/** `reader` is called before each print; the function it returns says whether a watch may still print what it holds. */
export function createWatchEvents(hermitDir: string, timing: EventTiming, reader: () => (id: string) => boolean) {
  const dir = path.join(hermitDir, 'state/watch-events');
  const fileOf = (id: string) => path.join(dir, fileName(id));
  const queues = new Map<string, Queue>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPrint = 0;

  function save(id: string, at: number, text: string, p: Pending): void {
    const file = fileOf(id);
    if (text.length > STORED_LINE_MAX) p.partial = true;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= FILE_MAX) {
        fs.renameSync(file, `${file}.1`);
        p.partial ||= p.rotated;
        p.rotated = p.count > 0;
      }
      fs.appendFileSync(file, `${new Date(at).toISOString()} ${cut(text, STORED_LINE_MAX)}\n`, { mode: 0o600 });
    } catch { p.partial = true; }
  }

  function where(id: string): string {
    const file = fileOf(id);
    const shown = path.relative(path.dirname(hermitDir), file);
    return fs.existsSync(`${file}.1`) ? `${shown} (older ones: same name plus .1)` : shown;
  }

  function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    const due = Math.min(...[...queues.values()].flatMap(q => q.pending ? [Math.max(q.pending.since + timing.settle, q.next)] : []));
    if (due !== Infinity) timer = setTimeout(flush, Math.max(0, Math.max(due, lastPrint + timing.gap) - Date.now()));
  }

  function flush(): void {
    const now = Date.now();
    const allowed = reader();
    for (const [id, q] of queues) if (q.pending && !allowed(id)) queues.delete(id);
    const due = [...queues].filter(([, q]) => q.pending && q.next <= now);
    const out: string[] = [];
    let used = 0;
    for (const [id, q] of due) {
      const p = q.pending!;
      const short = `${p.first}\n${heldLine(id, p.description, p.count, p.since, where(id), p.partial)}`;
      const whole = p.size <= PRINT_MAX && p.texts.every(t => t.length <= LINE_MAX);
      const text = whole ? p.texts.join('\n') : short;
      if (used && used + text.length > PRINT_MAX) continue;
      out.push(text);
      used += text.length + 1;
      q.pending = null;
      // Only a watch that keeps sending more than fits waits longer, and a quiet spell resets it.
      if (whole || p.count === 1) Object.assign(q, { next: 0, gap: timing.gap });
      else Object.assign(q, { next: now + q.gap, gap: Math.min(q.gap * 2, timing.maxGap) });
      // Printed watches go to the back, so one left out leads the next print.
      queues.delete(id);
      queues.set(id, q);
    }
    if (out.length) {
      console.log(out.join('\n'));
      lastPrint = now;
    }
    schedule();
  }

  return {
    /** `render` gives the line as printed, for a full or cut description; `line` is the event alone. */
    add(id: string, description: string, render: (description: string) => string, line: string): void {
      const now = Date.now();
      const text = render(description);
      let q = queues.get(id);
      if (!q) queues.set(id, q = { pending: null, next: 0, gap: timing.gap });
      const fresh = !q.pending;
      if (fresh && now >= q.next + q.gap) q.gap = timing.gap;
      const p = q.pending ??= { description, texts: [], size: 0, count: 0, since: now, partial: false, rotated: false,
        first: text.length <= LINE_MAX ? text : cut(render(cut(description, 80)), LINE_MAX) };
      save(id, now, line, p);
      p.count++;
      if (p.size <= PRINT_MAX) {
        p.texts.push(text);
        p.size += text.length + 1;
      }
      if (fresh) schedule();
    },
    /** A stopped watch says nothing more; its file stays until the watch leaves config. */
    forget(id: string): void {
      queues.delete(id);
      schedule();
    },
    /** Deletes every event file except those of these watches. */
    prune(ids: string[]): void {
      const kept = new Set(ids.flatMap(id => [fileName(id), `${fileName(id)}.1`]));
      let names: string[] = [];
      try { names = fs.readdirSync(dir); } catch {}
      for (const name of names) if (!kept.has(name)) try { fs.unlinkSync(path.join(dir, name)); } catch {}
    },
    close(): void { if (timer) clearTimeout(timer); },
  };
}
