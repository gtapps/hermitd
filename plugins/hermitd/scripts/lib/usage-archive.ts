// state/usage-metrics.jsonl → which compiled/ documents nobody used, and the move
// that puts them away. `weekly-review.ts` lists them; `maintenance.ts` moves them and
// compacts the ledger.
//
// Subagent reads do reach the ledger (PostToolUse fires for sidechain calls,
// probed on CC 2.1.239), so "no tracked use" is real evidence. Startup injection
// stays untracked, which is why foundational/topic/review artifacts are exempt.

import fs from 'node:fs';
import path from 'node:path';
import { readFrontmatter, globDir } from './frontmatter';
import { readJson } from './cli';
import { writeFileAtomic } from './md-write';

type Json = any;

export type UnusedDoc = { stem: string; lastRead: number | null; date: Date; audience: unknown };
export type UnusedDocs = {
  docs: UnusedDoc[];
  staleDays: number;
  autoArchive: boolean;
  /** The ledger holds at least one compiled/ read, so an unread document means something. */
  evidence: boolean;
};

const DAY_MS = 86400000;
const RUN_CAP = 10;
const USAGE_RETENTION_DAYS = 180;
const ledgerPath = (hermitDir: string) => path.join(hermitDir, 'state', 'usage-metrics.jsonl');
const archivedPath = (hermitDir: string) => path.join(hermitDir, 'state', 'usage-archived.json');

function archivedOnce(hermitDir: string): Set<string> {
  const stems = readJson(archivedPath(hermitDir))?.stems;
  return new Set(Array.isArray(stems) ? stems.filter((stem: unknown) => typeof stem === 'string') : []);
}

/** Documents with no tracked use in the window, oldest first. Reads only. */
export function unusedDocs(hermitDir: string, knowledge: Json, nowMs: number): UnusedDocs {
  // Settled values: only the >0 floor does work, since a hand-edited 0 or negative
  // would make every document instantly stale.
  const staleDays = knowledge.usage_stale_days > 0 ? knowledge.usage_stale_days : 30;
  // An explicit null means off, like `false`.
  const autoArchive = knowledge.usage_auto_archive === true;
  const staleMs = staleDays * DAY_MS;

  let ledgerStartMs: number | null = null;
  let evidence = false;
  const lastReadMs = new Map<string, number>(); // key: compiled/ doc stem
  try {
    for (const line of fs.readFileSync(ledgerPath(hermitDir), 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        const tsMs = Date.parse(e.ts);
        if (!Number.isFinite(tsMs)) continue;
        if (ledgerStartMs === null || tsMs < ledgerStartMs) ledgerStartMs = tsMs;
        if (e.kind === 'compiled' && typeof e.name === 'string') {
          evidence = true;
          const prev = lastReadMs.get(e.name);
          if (prev === undefined || tsMs > prev) lastReadMs.set(e.name, tsMs);
        }
      } catch {}
    }
  } catch {}

  const docs: UnusedDoc[] = [];
  const found = { docs, staleDays, autoArchive, evidence };
  // Guard: a ledger younger than the staleness window (or missing entirely)
  // would make every doc look unused, so say nothing rather than mislead.
  if (ledgerStartMs === null || nowMs - ledgerStartMs < staleMs) return found;

  // A document archived once and moved back is the operator's to keep.
  const restored = autoArchive && evidence ? archivedOnce(hermitDir) : new Set<string>();
  for (const docPath of globDir(path.join(hermitDir, 'compiled'), /^[^.].*\.md$/)) {
    const fm = readFrontmatter(docPath);
    if (!fm || !fm.type) continue;
    // Same exemptions as archive-compiled.ts: foundational + topic pages are
    // living documents; also skip weekly-review's own generated output.
    if ((fm.tags || []).includes('foundational') || fm.type === 'topic' || fm.type === 'review' || fm.generated) continue;
    const dateStr = fm.updated || fm.created;
    if (!dateStr) continue;
    const date = new Date(dateStr);
    if (isNaN(date.getTime()) || nowMs - date.getTime() < staleMs) continue;
    const stem = path.basename(docPath, '.md');
    if (restored.has(stem)) continue;
    const lastRead = lastReadMs.get(stem) ?? null;
    if (lastRead !== null && lastRead >= nowMs - staleMs) continue;
    docs.push({ stem, lastRead, date, audience: fm.audience });
  }
  docs.sort((a, b) => a.date.getTime() - b.date.getTime());
  return found;
}

/**
 * Move unused documents into compiled/.archive/ (move only, never delete).
 *
 * Three limits beyond the ledger-age guard, all of them about evidence:
 *  - The ledger must hold at least one compiled read. A hook that never fired
 *    produces exactly the same "nothing was used" ledger as a genuinely idle week.
 *  - A stem archived once is never archived again: moving the file back is the
 *    documented restore, and a move leaves no read event.
 *  - At most RUN_CAP moves per run, so a backlog does not empty compiled/ in one go.
 */
export function archiveUnusedDocs(hermitDir: string, knowledge: Json, nowMs: number): { moved: UnusedDoc[]; failed: number } {
  const { docs, autoArchive, evidence } = unusedDocs(hermitDir, knowledge, nowMs);
  const moved: UnusedDoc[] = [];
  let failed = 0;
  if (!autoArchive || !evidence || docs.length === 0) return { moved, failed };
  const compiledDir = path.join(hermitDir, 'compiled');
  const archiveDir = path.join(compiledDir, '.archive');
  fs.mkdirSync(archiveDir, { recursive: true });
  const recorded = archivedOnce(hermitDir);
  for (const doc of docs) {
    if (moved.length >= RUN_CAP) break;
    let dest = path.join(archiveDir, `${doc.stem}.md`);
    if (fs.existsSync(dest)) dest = path.join(archiveDir, `${doc.stem}-${Date.now()}.md`);
    try {
      // Recorded before the move, so a move that landed can never lack its restore marker.
      writeFileAtomic(archivedPath(hermitDir), JSON.stringify({ stems: [...recorded, doc.stem] }, null, 2));
      fs.renameSync(path.join(compiledDir, `${doc.stem}.md`), dest);
      recorded.add(doc.stem);
      moved.push(doc);
    } catch {
      failed++;
    }
  }
  if (failed) writeFileAtomic(archivedPath(hermitDir), JSON.stringify({ stems: [...recorded] }, null, 2));
  return { moved, failed };
}

/**
 * Compact the usage ledger: keep events <180d, plus the single newest event per
 * stale kind:name pair (preserves last-used forever), plus the ledger-start meta line.
 */
export function compactUsageLedger(hermitDir: string, nowMs: number): number {
  const file = ledgerPath(hermitDir);
  if (!fs.existsSync(file)) return 0;
  const cutoffMs = nowMs - USAGE_RETENTION_DAYS * DAY_MS;
  const lines = fs.readFileSync(file, 'utf-8').split('\n').filter(l => l.trim());

  let metaLine: string | null = null;
  const recent: string[] = [];
  const staleLatest = new Map<string, { ts: number; line: string }>();
  for (const line of lines) {
    let e: Json;
    try { e = JSON.parse(line); } catch { recent.push(line); continue; }
    if (e.kind === 'meta' && e.event === 'ledger-start') {
      if (!metaLine) metaLine = line;
      continue;
    }
    const tsMs = Date.parse(e.ts);
    if (!Number.isFinite(tsMs) || tsMs >= cutoffMs) { recent.push(line); continue; }
    const key = `${e.kind}:${e.name}`;
    const prev = staleLatest.get(key);
    if (!prev || tsMs > prev.ts) staleLatest.set(key, { ts: tsMs, line });
  }
  const kept = [...(metaLine ? [metaLine] : []), ...[...staleLatest.values()].map(v => v.line), ...recent];
  if (kept.length < lines.length) {
    writeFileAtomic(file, kept.join('\n') + (kept.length ? '\n' : ''), undefined, { temporary: `${file}.tmp` });
  }
  return lines.length - kept.length;
}
