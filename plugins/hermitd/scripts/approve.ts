#!/usr/bin/env bun
// Usage: bun approve.ts <project>
//        bun approve.ts note unannounced <project>             prints the pending candidate whose notice has not reached chat
//        bun approve.ts note notified <project> <candidate>    the notice for that candidate was delivered
//        bun approve.ts note doctor_requested <project> <candidate>   the doctor fallback was asked for that candidate
//        bun approve.ts note deployed <project> <set-path>     that approved set is now running
//        bun approve.ts review <project> [--json] [--expect <fingerprint> --by <person> --via <tool>]
//                                                               the preview, or a yes given in another tool; `hermitd approve` checks the flags
// A mark prints `OK` when it changed the note, nothing when it was already set or does not apply.
// With HERMIT_APPROVE_SUMMARY=1 (set by `hermitd approve` only) a successful run also says whether
// anything changed and what applies an approved set that has not started yet.
import path from 'node:path';
import { HOST_BEHIND, behindMessage, rendererCheck, APPLY_APPROVED, approveExpected, approveProject, deploymentState, markApprovalNote, previewProject, ReviewError, unannouncedCandidate } from './lib/approval';
import { isContainer } from './lib/container';
import { failJson, printJson } from './lib/cli';
import { UPDATE_PROMPT_TIMEOUT_MS } from './lib/terminal-prompt';
import { appendEvent } from './lib/upgrade-attempt';
import fs from 'node:fs';

/** Never part of an update: it leaves the upgrade record alone. */
function review(args: string[]): void {
  const [project] = args;
  const json = args[1] === '--json';
  const [, fingerprint, , by, , via] = args.slice(json ? 2 : 1);
  const report = json ? undefined : (line: string) => console.log(line);
  try {
    const result = fingerprint === undefined ? previewProject(project, { report }) : approveExpected(project, { fingerprint, by, via }, { report });
    if (json) printJson(result);
    if (fingerprint !== undefined && result.status !== 'approved') process.exitCode = 1;
  } catch (error) {
    if (!json) throw error instanceof ReviewError ? new Error(error.next) : error;
    printJson(error instanceof ReviewError ? { error: error.token, next: error.next }
      : { error: 'review_failed', next: 'Run the same command without --json to read the error. It can quote a line of the agent\'s settings.' });
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    if (isContainer()) {
      printJson({ error: 'host_only' });
      process.exitCode = 1;
    } else if (process.argv[2] === 'check-renderer') {
      const check = rendererCheck(process.argv[3]);
      if (check?.blocked) {
        console.error(behindMessage(check.version, process.argv[3]));
        process.exitCode = HOST_BEHIND;
      }
    } else if (process.argv[2] === 'note') {
      const [mark, project, value, ...extra] = process.argv.slice(3);
      if (!project || extra.length) throw new Error('usage');
      if (mark === 'unannounced' && value === undefined) {
        const candidate = unannouncedCandidate(project);
        if (candidate) console.log(candidate);
      } else if ((mark === 'notified' || mark === 'doctor_requested' || mark === 'deployed') && value) {
        if (markApprovalNote(project, mark, mark === 'deployed' ? path.basename(value) : value)) console.log('OK');
      } else throw new Error('usage');
    } else if (process.argv[2] === 'review' && process.argv[3]) {
      review(process.argv.slice(3));
    } else {
      const [project, ...extra] = process.argv.slice(2);
      if (!project || extra.length) throw new Error('usage');
      const result = await approveProject(project, { timeoutMs: UPDATE_PROMPT_TIMEOUT_MS });
      const attempt = process.env.HERMIT_UPGRADE_ATTEMPT;
      if (attempt) {
        const dir = path.join(fs.realpathSync(project), '.hermit');
        if (result.code === 0) appendEvent(dir, attempt, 'stage', { stage: 'approved', state: 'updating' });
        else if (result.code === HOST_BEHIND) appendEvent(dir, attempt, 'blocked', { reason: result.reason });
        else if (result.reason === 'cancelled' || result.reason === 'declined' || result.reason === 'timeout') {
          appendEvent(dir, attempt, 'cancelled', { reason: result.reason === 'timeout' ? 'approval_timeout' : result.reason });
        } else appendEvent(dir, attempt, 'blocked', { reason: 'approval_required', detail: result.reason });
      }
      process.exitCode = result.code;
      // No applied set: the store sits inside the project and nothing was recorded.
      if (result.applied && process.env.HERMIT_APPROVE_SUMMARY === '1') {
        if (result.unchanged) console.log('No changes since the last approval.');
        if (deploymentState(project) === 'approved_not_deployed') console.log('The approved set has not started yet. ' + APPLY_APPROVED);
      }
    }
  } catch (error) {
    if (process.argv[2] === 'note') failJson(error, 'approval_failed');
    else console.error('[hermit] ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
