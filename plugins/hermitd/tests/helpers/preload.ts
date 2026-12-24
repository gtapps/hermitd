import fs from 'node:fs';
import os from 'node:os';
import { ancestorGit } from './workdir';

// Keep operator channel state out of fixtures and their subprocesses. Tests
// can set explicit overrides after preload when exercising env precedence.
delete process.env.DISCORD_STATE_DIR;
delete process.env.TELEGRAM_STATE_DIR;
// A suite started by an agent or a background session would read as unattended.
delete process.env.HERMIT_MANAGED;
delete process.env.CLAUDE_JOB_DIR;
// An inherited update attempt makes every fixture update join a missing attempt.
// Bun.spawn without `env` ignores these deletes; spawns that run an update pass `env: process.env`.
delete process.env.HERMIT_UPGRADE_ATTEMPT;
delete process.env.HERMIT_UPGRADE_ACTOR;

// Spawned scripts inherit process.env, so one default covers every mock Discord
// server: the 2s production lookup bound aborts under parallel test load.
process.env.HERMIT_DISCORD_LOOKUP_TIMEOUT_MS ??= '30000';

// Evidence deadlines are set per call or on the specific child under test.
delete process.env.LATER_CHECK_TIMEOUT_MS;

// Production waits that negative-path tests sit out in full. No test registers a
// Claude Code Monitor or worker, so short bounds change only how long they wait.
process.env.HEARTBEAT_MONITOR_SLICE_SECONDS ??= '1';
process.env.HERMIT_FIRST_TICK_WAIT_MS ??= '1000';
process.env.HERMIT_TRUST_SETTLE_MS ??= '100';

// A `.git` above the temp root (a stray `git init`, a sandbox placeholder) puts
// every fixture inside a repository for code that walks up for `.git`, so
// fixtures move to a clean temp root. os.tmpdir() reads TMPDIR per call.
const stray = ancestorGit(os.tmpdir());
if (stray) {
  const fallback = '/var/tmp';
  if (!fs.existsSync(fallback) || ancestorGit(fallback)) {
    throw new Error(`${stray} sits above the temp directory and ${fallback} is not a clean fallback; remove it or set TMPDIR outside any repository`);
  }
  process.env.TMPDIR = fallback;
}

// No test may reach the real Claude Code CLI: a changed gate or send script starts a
// headless review (lib/script-review.ts), which would be a paid run. This stand-in
// fails, so an unpinned script in a fixture reads as "could not be reviewed". Tests
// that exercise the review put their own `claude` earlier on PATH.
const bin = `${import.meta.dir}/no-claude`;
if (Bun.which('claude', { PATH: bin }) !== `${bin}/claude`) throw new Error('Test Claude stub is not reachable on PATH');
process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
