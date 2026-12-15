// The working-folder drift stage (scripts/lib/cwd-drift.ts) and its Stop-pipeline wiring.
//
// Usage: bun run test hermitd -- tests/cwd-drift.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { startHttpStub } from './helpers/http-stub';
import { markGuest } from '../scripts/lib/guest-marker';
import { cwdDriftNotice } from '../scripts/lib/cwd-drift';
import { writePtMessages } from './helpers/pt-messages';

const MANAGED = { HERMIT_MANAGED: '1' };
const CONFIG = () => ({ always_on: true });

function setup(): { wd: Workdir; dir: string; root: string; away: string } {
  const wd = setupWorkdir();
  const root = fs.realpathSync(wd.dir);
  const away = path.join(root, '.claude', 'worktrees', 'feature');
  fs.mkdirSync(away, { recursive: true });
  return { wd, dir: path.join(root, '.hermit'), root, away };
}

const stop = (cwd: string, session = 's1') => ({ session_id: session, hook_event_name: 'Stop', cwd });

describe('cwdDriftNotice', () => {
  test('one notice per drift episode, re-armed when cwd returns to the launch root', () => {
    const { wd, dir, root, away } = setup();
    try {
      expect(cwdDriftNotice(stop(root), dir, CONFIG, MANAGED)).toBeNull();
      const text = cwdDriftNotice(stop(away), dir, CONFIG, MANAGED);
      expect(text).toContain(away);
      expect(text).toContain(root);
      expect(cwdDriftNotice(stop(away), dir, CONFIG, MANAGED)).toBeNull();
      expect(cwdDriftNotice(stop(path.join(root, 'elsewhere')), dir, CONFIG, MANAGED)).toBeNull();
      expect(cwdDriftNotice(stop(root), dir, CONFIG, MANAGED)).toBeNull();
      expect(cwdDriftNotice(stop(away), dir, CONFIG, MANAGED)).not.toBeNull();
    } finally { wd.cleanup(); }
  });

  test('silent for a guest (helper), an unmanaged or attended session, a disabled notice, or no cwd', () => {
    const { wd, dir, away } = setup();
    try {
      markGuest(path.join(dir, 'state'), 'helper');
      expect(cwdDriftNotice(stop(away, 'helper'), dir, CONFIG, MANAGED)).toBeNull();
      expect(cwdDriftNotice(stop(away), dir, CONFIG, {})).toBeNull();
      expect(cwdDriftNotice(stop(away), dir, () => ({ always_on: false }), MANAGED)).toBeNull();
      expect(cwdDriftNotice(stop(away), dir, () => ({ always_on: true, notices: { cwd_drift: false } }), MANAGED)).toBeNull();
      expect(cwdDriftNotice({ session_id: 's1' }, dir, CONFIG, MANAGED)).toBeNull();
      // None of those opened an episode, so the resident's first drift still notifies.
      expect(cwdDriftNotice(stop(away), dir, CONFIG, MANAGED)).not.toBeNull();
    } finally { wd.cleanup(); }
  });

  test('speaks the configured language', () => {
    const { wd, dir, away } = setup();
    try {
      writePtMessages(dir);
      expect(cwdDriftNotice(stop(away), dir, () => ({ always_on: true, language: 'pt' }), MANAGED)).toContain('pasta de trabalho');
    } finally { wd.cleanup(); }
  });
});

describe('stop-pipeline cwd drift', () => {
  test('a resident Stop outside the launch root sends the notice once', async () => {
    const stub = startHttpStub();
    const { wd, root, away } = setup();
    try {
      const stateDir = path.join(root, '.claude.local', 'channels', 'telegram');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
      fs.writeFileSync(path.join(stateDir, 'access.json'), JSON.stringify({ dmPolicy: 'pairing', allowFrom: [] }));
      fs.writeFileSync(path.join(root, '.hermit', 'config.json'), JSON.stringify({
        always_on: true,
        channels: {
          primary: 'telegram',
          telegram: { enabled: true, default_chat_id: '12345', allowed_users: ['u1'], state_dir: '.claude.local/channels/telegram' },
        },
      }));
      const run = () => runScript('stop-pipeline.ts', {
        stdin: JSON.stringify(stop(away)),
        cwd: root,
        env: { ...MANAGED, HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect((await run()).exitCode).toBe(0);
      expect((await run()).exitCode).toBe(0);
      expect(stub.requests).toHaveLength(1);
      expect(stub.requests[0].body.text).toContain(away);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });
});
