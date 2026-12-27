// The review of a watch as it is saved or turned on, so whoever asked hears the verdict in the same turn. The watch
// monitor keeps an unreviewed one from starting (watchHold), whichever way it reached config.

import { isDeepStrictEqual } from 'node:util';

import { persistConfig } from './config-write';
import { adoptConfiguredScripts, pinState, readPins, watchEntries } from './script-pins';
import { reviewWatch } from './script-review';
import { watchKey, watchText } from './watch-text';

type Json = any;

export type HeldWatch = { id: string; reason: 'refused' | 'unreviewed' | 'review_off' };

/** Reviews each watch this write added, changed or turned on, and turns a refused one off. Returns those not running. */
export async function reviewSavedWatches(hermitDir: string, config: Json, before: Json[]): Promise<HeldWatch[]> {
  if (config.script_review?.watches === false) return [];
  const saved = watchEntries(config).filter(entry => entry.enabled === true && !before.some(prior => isDeepStrictEqual(prior, entry)));
  if (!saved.length) return [];
  // The first pin creates the store, so scripts and watches from before pins are adopted first.
  adoptConfiguredScripts(hermitDir, () => ({ ...config, monitors: before }));
  const held: HeldWatch[] = [];
  for (const { id } of saved) {
    const reason = await reviewWatch(hermitDir, id);
    if (reason !== 'passed') held.push({ id, reason });
  }
  const refused = new Set(held.filter(({ reason }) => reason === 'refused').map(({ id }) => id));
  if (refused.size) {
    const pins = readPins(hermitDir);
    // Another save may have replaced the watch meanwhile, and that text has its own verdict.
    const isRefused = (entry: Json) => refused.has(entry?.id) && typeof entry.command === 'string' && pinState(hermitDir, watchKey(entry.id), pins, watchText(hermitDir, entry.command)).state === 'blocked';
    persistConfig({
      hermitDir, actor: 'script-review',
      mutate: (current: Json) => ({ after: { ...current, monitors: current.monitors.map((entry: Json) => isRefused(entry) ? { ...entry, enabled: false } : entry) } }),
    });
  }
  return held;
}
