// Checklist classifiers and alert-key helpers shared by precheck, alert-update,
// and their coherence tests.

import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './hash';
import { writeFileAtomic } from './md-write';

// Does a HEARTBEAT.md checklist item represent the default proposal-scan item?
// Matches the shipped default ("Review `proposals/` for any with `status:
// proposed` …"): it references proposals AND the `proposed` status it scans for.
// A custom item that merely mentions proposals without that status keyword falls
// through to the generic alert-based rule (unchanged, conservative).
//
// Residual (documented, not eliminated): a compound custom item that DOES contain
// both `proposals/` and `proposed` plus an unrelated clause is classified here and
// can reach 'clean' on an empty queue, skipping the unrelated clause's LLM eval.
// The robust fix is a structural marker in the template, but `hermit-evolve` does
// not migrate operator-edited HEARTBEAT.md, so prose-matching is retained to keep
// the optimization working for existing installs. The coherence test in
// heartbeat-default-scan.test.ts pins the shipped template against this predicate
// so a template reword can't silently reintroduce the wasted-dispatch bug.
export function isProposalScanItem(itemText: string): boolean {
  return /proposals?[\/\s]/i.test(itemText) && /\bproposed\b/i.test(itemText);
}

// Does a HEARTBEAT.md checklist item represent the default credential-expiry item?
// Precheck only, to skip a wake when the probes are healthy; the evaluator gets the
// probe verdict on every evaluate, whatever the wording. Matches the `credential-expiry`
// token plus either the shipped line's "declared credential" or the older line installed
// agents keep (which named state/doctor-report.json); hermit-evolve does not migrate
// operator-edited HEARTBEAT.md.
//
// Residual (documented, not eliminated): a compound custom item that carries both
// markers plus an unrelated clause can resolve clean in the precheck, skipping that
// clause until another item wakes the tick.
export function isCredentialExpiryItem(itemText: string): boolean {
  return /credential-expiry/i.test(itemText)
    && (/declared credential/i.test(itemText) || /doctor-report\.json/i.test(itemText));
}

function alnumSlug(text: string, maxLen: number): string {
  return text
    .replace(/^[-*+]\s*(\[.\]\s*)?/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, maxLen);
}

// A checklist line without its bullet, checkbox and trailing trust token, lowercased.
function itemBody(itemText: string): string {
  return itemText.trim().replace(/^[-*+]\s*(\[.\]\s*)?/, '')
    .replace(/\s*\[(ask|act|note)\]\s*$/i, '')
    .trim().toLowerCase().replace(/\s+/g, ' ');
}

// Normalises a HEARTBEAT.md checklist item to its dedup key.
// Key format: 'checklist:<first-32-chars-normalized>-<first-8-hex-of-body-hash>'.
// A line in a script with no a-z or 0-9 has an empty slug and is keyed by its hash alone.
export function normalizeItemKey(itemText: string): string | null {
  const body = itemBody(itemText);
  const slug = body.replace(/[^a-z0-9]/g, '').slice(0, 32);
  return body ? `checklist:${slug}-${sha256(body).slice(0, 8)}` : null;
}

// Fallback key for unresolvable / freeform firing entries.
// Key format: 'custom:<first-100-chars-normalized>', or 'custom:-<first-8-hex-of-body-hash>'
// when the slug would hold nothing but the trust token. The slug path stays on the raw text,
// token included, so keys already in installed alert state keep matching.
export function normalizeCustomKey(text: string): string | null {
  const body = itemBody(text);
  if (body && !alnumSlug(text.replace(/\s*\[(ask|act|note)\]\s*$/i, ''), 100)) return `custom:-${sha256(body).slice(0, 8)}`;
  const n = alnumSlug(text, 100);
  return n ? `custom:${n}` : null;
}

export function parseChecklistItems(content: string): string[] {
  return content
    .split('\n')
    .map(l => l.trim())
    .filter(l => /^[-*+]\s/.test(l));
}

export type ItemTrust = 'ask' | 'act' | 'note';

/** The trailing trust token of a checklist item; an item without one asks. */
export function itemTrust(itemText: string): ItemTrust {
  const token = itemText.trim().match(/\[(ask|act|note)\]$/i);
  return token ? token[1].toLowerCase() as ItemTrust : 'ask';
}

/** Each checklist key in `<stateDir>/HEARTBEAT.md` with its trust token. `null` on any read failure. */
export function checklistTrust(stateDir: string): Map<string, ItemTrust> | null {
  try {
    const content = fs.readFileSync(path.join(stateDir, 'HEARTBEAT.md'), 'utf-8');
    const trust = new Map<string, ItemTrust>();
    for (const item of parseChecklistItems(content)) {
      const key = normalizeItemKey(item);
      if (key) trust.set(key, itemTrust(item));
    }
    return trust;
  } catch {
    return null;
  }
}

/** Derived key set from `<stateDir>/HEARTBEAT.md`. `null` on any read failure. */
export function canonicalChecklistKeys(stateDir: string): Set<string> | null {
  const trust = checklistTrust(stateDir);
  return trust && new Set(trust.keys());
}

/** The lock every HEARTBEAT.md writer holds, so edits and the quarantine exclude each other. */
export const checklistLock = (dir: string): string => path.join(dir, 'state', 'heartbeat-items.lock');

/**
 * Writes HEARTBEAT.md atomically, keeping its mode, then records the change in the
 * settings audit ledger. Returns false when only the audit row failed: the checklist
 * is already written, so a missed row must not read as a failed write.
 */
export function writeChecklist(dir: string, content: string): boolean {
  const file = path.join(dir, 'HEARTBEAT.md');
  writeFileAtomic(file, content, fs.statSync(file).mode & 0o777);
  const audit = Bun.spawnSync([process.execPath, path.join(import.meta.dir, '..', 'settings-edit.ts'), path.join(dir, 'config.json'), 'record-file', 'HEARTBEAT.md'],
    { env: { ...process.env, AGENT_DIR: path.resolve(dir) } });
  return audit.exitCode === 0;
}
