#!/usr/bin/env bun
// Usage: bun approval-notice.ts <hermit-dir>
// Tells the chats that get technical messages that a Docker change waits for a terminal approval.
// The host runs it inside the agent's container when a lifecycle command stopped with no
// terminal to ask. Fixed catalog text, no model turn. Prints the sender's verdict: `OK`
// when delivered, else {"error":"<token>"} at exit 1.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { emit, exitError } from './lib/cli';
import { readSettledConfig } from './lib/config-read';
import { LOCKED, loadMessages } from './lib/messages';

if (import.meta.main) {
  const hermitDir = process.argv[2];
  if (!hermitDir || process.argv.length > 3) exitError('usage');
  let language: unknown;
  try { language = readSettledConfig(hermitDir).language; } catch {}
  const text = loadMessages(hermitDir, language).t('docker_approval_pending', { approve: LOCKED.host_approve });
  const sent = spawnSync(process.execPath, [path.join(import.meta.dir, 'channel-send.ts'), hermitDir, '--notice'], {
    input: JSON.stringify({ maintainer: text }), encoding: 'utf8', timeout: 15000,
  });
  let out: { status?: string; reason?: string; error?: string } = {};
  try { out = JSON.parse(sent.stdout); } catch { out = { error: sent.error ? 'send_failed' : 'no_output' }; }
  // Kept on the host is no chat told: the lifecycle command then says so in its terminal.
  if (out.status === 'delivered' && !out.reason) emit('OK');
  exitError(out.error ?? out.reason ?? 'send_failed');
}
