// Delivery of config watch events. Claude Code cuts a long monitor line, cuts a large batch and
// drops notifications that come too fast, without naming the watch (measured on 2.1.358: 500 and
// 3,000 characters, one per 2 s). So every event goes to its watch's file, and what is printed is
// paced and kept small. Events that do not fit are announced under their own watch id, because the
// settings gate reads a wake's chat from that line (lib/trigger-source.ts).

import fs from 'node:fs';
import path from 'node:path';
import { clip } from './sanitize';

const LINE_MAX = 500;
const PRINT_MAX = 2000;
const FILE_MAX = 1024 * 1024;
const STORED_LINE_MAX = 64 * 1024;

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
  unsaved: boolean;
}
interface Queue { pending: Pending | null; next: number; gap: number }

const cut = (text: string, max: number) => text.length <= max ? text : `${clip(text, max - 1)}…`;
/** An id is free text in config, so it is encoded before it names a file. */
const fileName = (id: string) => `${encodeURIComponent(id.toWellFormed())}.log`;

export function heldLine(id: string, description: string, count: number, since: number, file: string | null): string {
  const from = new Date(since).toISOString();
  return `WATCH_EVENT [hermit-watch:${id}] (${cut(description, 80)}) `
    + `${count} event(s) since ${from}, not shown in full here`
    + (file ? `. Read them in ${file}` : ' and not all saved. Check the source.');
}

export function createWatchEvents(hermitDir: string, timing: EventTiming) {
  const dir = path.join(hermitDir, 'state/watch-events');
  const fileOf = (id: string) => path.join(dir, fileName(id));
  const queues = new Map<string, Queue>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPrint = 0;

  function save(id: string, at: number, text: string): boolean {
    const file = fileOf(id);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= FILE_MAX) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${new Date(at).toISOString()} ${cut(text, STORED_LINE_MAX)}\n`, { mode: 0o600 });
      return true;
    } catch { return false; }
  }

  function where(id: string): string {
    const file = fileOf(id);
    const shown = path.relative(path.dirname(hermitDir), file);
    return fs.existsSync(`${file}.1`) ? `${shown} (older ones in ${shown}.1)` : shown;
  }

  function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    const due = Math.min(...[...queues.values()].flatMap(q => q.pending ? [Math.max(q.pending.since + timing.settle, q.next)] : []));
    if (due !== Infinity) timer = setTimeout(flush, Math.max(0, Math.max(due, lastPrint + timing.gap) - Date.now()));
  }

  function flush(): void {
    const now = Date.now();
    const due = [...queues].filter(([, q]) => q.pending && q.next <= now);
    const out: string[] = [];
    let used = 0;
    for (const [id, q] of due) {
      const p = q.pending!;
      const short = `${p.first}\n${heldLine(id, p.description, p.count, p.since, p.unsaved ? null : where(id))}`;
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
      const saved = save(id, now, line);
      let q = queues.get(id);
      if (!q) queues.set(id, q = { pending: null, next: 0, gap: timing.gap });
      const fresh = !q.pending;
      if (fresh && now >= q.next + q.gap) q.gap = timing.gap;
      const p = q.pending ??= { description, texts: [], size: 0, count: 0, since: now, unsaved: false,
        first: text.length <= LINE_MAX ? text : cut(render(cut(description, 80)), LINE_MAX) };
      p.count++;
      p.unsaved ||= !saved;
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
    /** Deletes the files of watches that are no longer in config. */
    prune(ids: string[]): void {
      const kept = new Set(ids.flatMap(id => [fileName(id), `${fileName(id)}.1`]));
      let names: string[] = [];
      try { names = fs.readdirSync(dir); } catch {}
      for (const name of names) if (!kept.has(name)) try { fs.unlinkSync(path.join(dir, name)); } catch {}
    },
    close(): void { if (timer) clearTimeout(timer); },
  };
}
