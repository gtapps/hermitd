// Stop hook: tells every feeder marked `turn_end` that the agent finished its turn, so a
// front end that waits for the end of a turn (the ACP adapter) can close it. A no-op
// without a relay config. Fails open: always drains stdin and exits 0.

import { feederFetch, loadConfig } from '../lib';

try { await Bun.stdin.text(); } catch {}
try {
  const config = loadConfig();
  if (config) await Promise.allSettled(config.feeders.filter((f) => f.turnEnd).map((f) => feederFetch(f, 'POST', '/idle', {}, 3000)));
} catch {}
process.exit(0);
