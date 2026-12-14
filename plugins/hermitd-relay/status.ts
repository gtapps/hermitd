#!/usr/bin/env bun
// Doctor-style check from a terminal: `bun <plugin>/status.ts` prints one JSON object with
// each feeder's reachability and self-check (for the OpenClaw feeder: its version and the
// SDK pieces it found). Exit 0 for every outcome; read `status`.

import { feederStatus, loadConfig, stateDir } from './lib';

try {
  const config = loadConfig();
  if (!config) {
    console.log(JSON.stringify({ status: 'not_configured', reason: 'no_config', state_dir: stateDir() }));
  } else {
    const feeders = await Promise.all(config.feeders.map(feederStatus));
    console.log(JSON.stringify({ status: feeders.every((f) => f.ok) ? 'ok' : 'degraded', feeders }));
  }
} catch (e) {
  console.log(JSON.stringify({ error: `config_invalid:${(e as Error).message ?? e}` }));
  process.exit(1);
}
