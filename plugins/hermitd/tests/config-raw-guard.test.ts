// The config file is sparse: tunables at their default are absent. A reader that
// parses it raw sees `undefined` where every other reader sees the default, so
// raw reads stay with writers and validators. Readers use readSettledConfig or
// readConfigOrNull (scripts/lib/config-read.ts).

import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, walkFiles } from './helpers/run';

const RAW_READERS: Record<string, string> = {
  'scripts/lib/config-read.ts': 'defines the raw read',
  'scripts/backup.ts': 'removes old keys from the raw file through settings-edit',
  'scripts/doctor-check.ts': 'checks for access settings from before the upgrade, which settled defaults drop',
  'scripts/rc-server.ts': 'validates explicit auth_mode before defaults can mask an unsupported value',
  'scripts/hermitd-stop.ts': 'patches always_on onto the raw file; settles its own read view',
  'scripts/hermitd-start.ts': 'patches always_on and the doctor schedule onto the raw file; needs the parse-failure signal',
  'scripts/channel-hook.ts': 'seeds a channel home onto the raw file',
  'scripts/channel-bot-id.ts': 'records a bot id onto the raw file',
  'scripts/proposal.ts': 'upserts a routine onto the raw file',
  'scripts/hermitd-watchdog-install.ts': 'pins a missing watchdog key through settings-edit',
  'scripts/lib/access-people.ts': 'a damaged list must read as not known, never as nobody',
  'scripts/lib/ask-rules-migrate.ts': 'the upgrade reads the old keys, which settled defaults no longer know',
  'scripts/lib/one-behavior-migrate.ts': 'the upgrade reads the old keys, which settled defaults no longer know',
  'scripts/lib/routines/finish.ts': 'a missing or malformed routines list must not read as a removed contract',
  'scripts/lib/routines/precheck.ts': 'a missing or malformed routines list must not clear run records',
};

const RAW_PARSERS: Record<string, string> = {
  'scripts/lib/config-read.ts': 'defines the raw read',
  'scripts/browser-host.ts': 're-reads monitors before writing them through settings-edit',
  'scripts/doctor-check.ts': 'feeds validate, which checks the file as written',
  'scripts/evolve-finalize.ts': 'writer: stamps versions and snapshots the file',
  'scripts/lib/approval.ts': 'tracks the approved file; compares normalized render inputs',
  'scripts/lib/compose-files.ts': 'reads written hatch answers (browser.enabled, transcription.enabled)',
  'scripts/lib/connector.ts': "the connector store's own config, not .hermit/config.json",
  'scripts/lib/host-registry.ts': 'reads the written agent_name',
  'scripts/resolve-outbound-channel.ts': 'reads written channels and language; reports the parse error',
};

function sources(): string[] {
  const isSource = (n: string) => n.endsWith('.ts') && !n.endsWith('.test.ts');
  return ['scripts', 'hooks']
    .flatMap((dir) => walkFiles(path.join(PLUGIN_ROOT, dir), isSource))
    .map((f) => path.relative(PLUGIN_ROOT, f))
    .sort();
}

test('only writers and validators read config.json raw', () => {
  const offenders: string[] = [];
  for (const file of sources()) {
    const text = fs.readFileSync(path.join(PLUGIN_ROOT, file), 'utf8');
    if (/\breadConfigRaw\(/.test(text) && !RAW_READERS[file]) offenders.push(`${file}: readConfigRaw`);
    if (/JSON\.parse\(.*(config\.json|configPath|CONFIG_PATH|configName)/.test(text) && !RAW_PARSERS[file]) offenders.push(`${file}: JSON.parse`);
  }
  expect(offenders).toEqual([]);
});
