import { hermitDir } from './lib/cc-compat';
import { printJson } from './lib/cli';
import { runHook } from './lib/hook-input';
import { appendEvent, current, readReceipt, runnerEnd, withLock } from './lib/upgrade-attempt';

if (import.meta.main) {
  await runHook(payload => {
    if (payload.agent_type !== 'hermitd:evolve-runner' || payload.tool_name !== 'SubagentHandback' ||
        typeof payload.agent_id !== 'string' || !payload.agent_id) return;
    const agentId = payload.agent_id;
    const dir = hermitDir();
    const attempt = current(dir);
    if (attempt?.stage !== 'evolve_started') return;
    const id = attempt.attempt_id;
    const deny = withLock(dir, 'handback', () => {
      const active = current(dir);
      if (active?.attempt_id !== id || active.stage !== 'evolve_started') return false;
      const events = readReceipt(dir, id, true);
      if (!events.length || !['none', 'partial'].includes(runnerEnd(events))) return false;
      if (events.some(row => row.event === 'handback_denied' && row.agent_id === agentId)) return false;
      appendEvent(dir, id, 'handback_denied', { agent_id: agentId });
      return true;
    }, { attemptId: id });
    if (deny) printJson({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Run upgrade-run --attempt ${id} --context full to record the upgrade outcome before handing back.`,
      },
    });
  });
}
