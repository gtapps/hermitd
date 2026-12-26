// A channel's send_script, reviewed when its file changes (lib/script-pins.ts).
//
// Sends never wait on a review: until one approves the new text, channel-send runs the
// approved text instead of the file. The routine monitor calls this once a poll. A review
// that approves stages the new pin, and the notice about it goes out through the approved
// script before the new one takes over, so a hostile change cannot word its own notice.

import { projectSendScript } from './channel-config';
import { pinKey, pinState, promoteStaged, readPins, storedText } from './script-pins';
import { reviewScript } from './script-review';

type Json = any;

/** `tick` runs after each review, so a long run of them does not read as a dead monitor. */
export async function reviewSendScripts(hermitDir: string, config: Json, tick: () => void = () => {}): Promise<void> {
  const keys = new Set<string>();
  for (const ch of Object.values(config?.channels ?? {}) as Json[]) {
    const script = ch?.enabled === false ? null : projectSendScript(ch);
    if (!script) continue;
    const key = pinKey(hermitDir, script);
    if (key) keys.add(key);
  }
  if (!keys.size) return;
  const pins = readPins(hermitDir);
  for (const key of keys) {
    const entry = pins[key];
    // Never pinned: channel-send pins it on first use. No approved text: nothing to compare.
    if (!entry?.hash) continue;
    let outcome: string | null = entry.staged ? 'committed' : null;
    const current = pinState(hermitDir, key, pins);
    if (!outcome && current.state === 'changed') {
      const review = reviewScript(hermitDir, key, 'send', { approved: storedText(hermitDir, entry.hash) });
      tick();
      outcome = review.outcome;
      // No verdict: say so once per text, not on every hourly retry.
      if (review.outcome === 'failed') {
        const first = review.reason !== 'retry_wait' && review.reason !== 'missing' && entry.retry?.hash !== current.hash;
        if (first) await notify(hermitDir, config, 'send_script_unreviewed', key);
        continue;
      }
    }
    if (outcome !== 'committed' && outcome !== 'refused') continue;
    await notify(hermitDir, config, outcome === 'committed' ? 'script_reviewed' : 'send_script_blocked', key);
    if (outcome === 'committed') promoteStaged(hermitDir, key);
  }
}

async function notify(hermitDir: string, config: Json, message: 'script_reviewed' | 'send_script_blocked' | 'send_script_unreviewed', key: string): Promise<void> {
  try {
    const { sendOperatorNotice } = await import('./channel-send');
    const { loadMessages } = await import('./messages');
    await sendOperatorNotice(hermitDir, { client: loadMessages(hermitDir, config?.language).t(message, { path: key }), kind: 'maintenance', timeoutMs: 8000 });
  } catch { /* fail-soft */ }
}
