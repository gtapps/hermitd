// The core mod's verdict on an agent mod about to load (mod/register.ts `plugin.register`),
// and the review that follows a refusal. An agent mod is a folder under `.claude/mods/`;
// it loads only while its files are the pinned text (lib/script-pins.ts, kind `mod`).
//
// Mods installed before mod pins existed are the operator's, approved the way they were
// installed: until this core version's upgrade has run, an unpinned mod is pinned as it is,
// once per agent, which is what the upgrade step itself does (`mod-install pin-existing`).

import fs from 'node:fs';
import path from 'node:path';

import { readSettledConfig } from './config-read';
import { writeFileAtomic } from './md-write';
import { modKey, modNameOf, MODS_DIR } from './mod-bundle';
import { commitPin, pinState, readScript, storedText } from './script-pins';
import { reviewScript } from './script-review';
import { cmpSemver } from './semver';

export type ModVerdict = { decision: 'pass' } | { decision: 'refuse'; state: string; name: string };

const ADOPTED_FILE = 'mod-pins-adopted.json';

function realpath(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** The agent mod name a plugin folder is, or null when the folder is not one of this agent's mods. */
export function agentModName(hermitDir: string, pluginRoot: string): string | null {
  const root = realpath(path.dirname(path.resolve(hermitDir)));
  const rel = path.relative(path.join(root, MODS_DIR), realpath(pluginRoot)).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return modNameOf(`${MODS_DIR}/${rel}`);
}

export function markAdopted(hermitDir: string): void {
  writeFileAtomic(path.join(hermitDir, 'state', ADOPTED_FILE), JSON.stringify({ at: new Date().toISOString() }) + '\n');
}

/** Before this version's upgrade has run on an agent that never pinned a mod. */
function adoptionOpen(hermitDir: string, ownVersion: string): boolean {
  if (fs.existsSync(path.join(hermitDir, 'state', ADOPTED_FILE))) return false;
  const applied = String(readSettledConfig(hermitDir)._hermit_versions?.hermitd ?? '0.0.0');
  return cmpSemver(applied, ownVersion) < 0;
}

/** Pass a pinned mod; refuse anything else of this agent's mods. Plugins that are not agent mods pass. */
export function checkMod(hermitDir: string, pluginRoot: string, ownVersion: string): ModVerdict {
  if (!fs.existsSync(hermitDir)) return { decision: 'pass' };
  const name = agentModName(hermitDir, pluginRoot);
  if (!name) return { decision: 'pass' };
  const key = modKey(name);
  const pin = pinState(hermitDir, key);
  if (pin.state === 'pinned') return { decision: 'pass' };
  if (pin.state === 'unpinned' && adoptionOpen(hermitDir, ownVersion)) {
    commitPin(hermitDir, key, readScript(hermitDir, key)!, 'mod');
    return { decision: 'pass' };
  }
  return { decision: 'refuse', state: pin.state, name };
}

export type ModReview = { outcome: 'pinned' | 'committed' | 'refused' | 'failed' | 'held'; name: string; notice?: 'mod_reviewed' | 'mod_blocked' | 'mod_unreviewed' };

/**
 * Review a refused mod once. A saved review re-pins it and queues a reload (`mod-install
 * review-commit`). A refusal holds it until restore; a run with no verdict is retried at the
 * next load after an hour. The operator hears once per text.
 */
export function reviewMod(hermitDir: string, pluginRoot: string): ModReview | null {
  const name = agentModName(hermitDir, pluginRoot);
  if (!name) return null;
  const key = modKey(name);
  const pin = pinState(hermitDir, key);
  if (pin.state === 'pinned') return { outcome: 'pinned', name };
  if (pin.state === 'blocked' || pin.state === 'missing') return { outcome: 'held', name };
  const review = reviewScript(hermitDir, key, 'mod', { approved: storedText(hermitDir, pin.entry?.hash) });
  if (review.outcome === 'committed') return { outcome: 'committed', name, notice: 'mod_reviewed' };
  if (review.outcome === 'refused') return { outcome: 'refused', name, notice: 'mod_blocked' };
  // retry_wait is a review already told about; missing has nothing to review.
  const first = review.reason !== 'retry_wait' && review.reason !== 'missing' && pin.entry?.retry?.hash !== pin.hash;
  return { outcome: 'failed', name, ...(first ? { notice: 'mod_unreviewed' as const } : {}) };
}
