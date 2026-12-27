// The review of a watch as it is saved or turned on, so whoever asked hears the verdict in the same turn. The watch
// monitor keeps an unreviewed one from starting (watchHold), whichever way it reached config.

import { isDeepStrictEqual } from 'node:util';

import { persistConfig } from './config-write';
import { adoptConfiguredScripts, watchEntries } from './script-pins';
import { reviewWatch } from './script-review';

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
    persistConfig({
      hermitDir, actor: 'script-review',
      mutate: (current: Json) => ({ after: { ...current, monitors: current.monitors.map((entry: Json) => refused.has(entry?.id) ? { ...entry, enabled: false } : entry) } }),
    });
  }
  return held;
}
