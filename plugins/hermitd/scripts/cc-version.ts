#!/usr/bin/env bun
// Usage: hermitd-run cc-version <hermit-dir>
// Prints {"running":"<version>"} for the resident session's Claude Code, or
// {"status":"unknown","reason":"no_session"} when no session is readable.
import { printJson } from './lib/cli';
import { runningClaudeVersion } from './lib/running-cc';

const running = runningClaudeVersion(process.argv[2] || '.hermit');
printJson(running ? { running } : { status: 'unknown', reason: 'no_session' });
