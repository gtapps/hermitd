// Stop hook: tells every feeder marked `turn_end` that the agent finished its turn, so a
// front end that waits for the end of a turn (the ACP adapter) can close it. A no-op
// without a relay config, and in any session not launched with the relay as a channel, so
// another session's Stop never ends the channel session's turn. Fails open: always drains
// stdin and exits 0.

import { feederFetch, launchedAsChannel, loadConfig } from '../lib';

try { await Bun.stdin.text(); } catch {}
try {
  const config = launchedAsChannel() ? loadConfig() : null;
  if (config) await Promise.allSettled(config.feeders.filter((f) => f.turnEnd).map((f) => feederFetch(f, 'POST', '/idle', {}, 3000)));
} catch {}
process.exit(0);
