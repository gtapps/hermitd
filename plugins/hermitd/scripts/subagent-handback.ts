// subagent-handback.ts — SubagentStop hook
//
// A task worker hands its record back when it reports a result or a question. One that ends
// without either (it failed, was stopped, or wrote only notes) still owns the record, and a
// record owned by a worker nobody runs reads as work in progress for good. SubagentStop names
// the agent that ended in `agent_id`, the id a record's `worker:<agentId>` owner carries, so this
// hands that worker's open records back to the resident. A subagent that owns no record costs
// a text scan of the task folder; the task library loads only when one does.
//
// Fail-open and side-effect-only: every path exits 0 with empty stdout.

import { agentId, hermitDir } from './lib/cc-compat';
import { runHook } from './lib/hook-input';
import { workerOwnsTask } from './lib/worker-owner';

runHook(async payload => {
  if (payload.hook_event_name !== 'SubagentStop') return;
  const id = agentId(payload);
  if (typeof id === 'string' && id && workerOwnsTask(hermitDir(), id)) (await import('./lib/tasks')).handBackWorkerTasks(hermitDir(), id);
});
