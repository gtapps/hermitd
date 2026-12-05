#!/usr/bin/env bun
// Usage: bun approve.ts <project>
//        bun approve.ts note unannounced <project>             prints the pending candidate whose notice has not reached chat
//        bun approve.ts note notified <project> <candidate>    the notice for that candidate was delivered
//        bun approve.ts note doctor_requested <project> <candidate>   the doctor fallback was asked for that candidate
//        bun approve.ts note deployed <project> <set-path>     that approved set is now running
// A mark prints `OK` when it changed the note, nothing when it was already set or does not apply.
// With HERMIT_APPROVE_SUMMARY=1 (set by `hermitd approve` only) a successful run also says whether
// anything changed and what applies an approved set that has not started yet.
import path from 'node:path';
import { APPLY_APPROVED, approveProject, deploymentState, markApprovalNote, unannouncedCandidate } from './lib/approval';
import { isContainer } from './lib/container';
import { failJson, printJson } from './lib/cli';

if (import.meta.main) {
  try {
    if (isContainer()) {
      printJson({ error: 'host_only' });
      process.exitCode = 1;
    } else if (process.argv[2] === 'note') {
      const [mark, project, value, ...extra] = process.argv.slice(3);
      if (!project || extra.length) throw new Error('usage');
      if (mark === 'unannounced' && value === undefined) {
        const candidate = unannouncedCandidate(project);
        if (candidate) console.log(candidate);
      } else if ((mark === 'notified' || mark === 'doctor_requested' || mark === 'deployed') && value) {
        if (markApprovalNote(project, mark, mark === 'deployed' ? path.basename(value) : value)) console.log('OK');
      } else throw new Error('usage');
    } else {
      const [project, ...extra] = process.argv.slice(2);
      if (!project || extra.length) throw new Error('usage');
      const result = await approveProject(project);
      process.exitCode = result.code;
      // No applied set: the store sits inside the project and nothing was recorded.
      if (result.applied && process.env.HERMIT_APPROVE_SUMMARY === '1') {
        if (result.unchanged) console.log('No changes since the last approval.');
        if (deploymentState(project) === 'approved_not_deployed') console.log('The approved set has not started yet. ' + APPLY_APPROVED);
      }
    }
  } catch (error) { failJson(error, 'approval_failed'); }
}
