import { test, expect } from 'bun:test';
import path from 'node:path';
import { runEvidence } from '../scripts/lib/evidence-runner';
import { withDir } from './helpers/workdir';
import { runScript, processRunning } from './helpers/run';

const LOOP = 'while :; do :; done';

for (const cmd of ["printf evidence; test -d .hermit", "printf failure >&2; exit 7", "printf '%03000d' 0", "printf '%02047d' 0; printf '€'", LOOP]) {
  test(`shared runner matches later check: ${cmd}`, withDir(async dir => {
    // Only the loop needs a short deadline; a short one on a terminating
    // command races process startup under parallel CI load.
    const timeoutMs = cmd === LOOP ? 100 : 30000;
    const env = { LATER_CHECK_TIMEOUT_MS: String(timeoutMs) };
    const added = await runScript('later.ts', { cwd: dir, args: ['add', path.join(dir, '.hermit'), '--claim', 'fixture check', '--cmd', cmd, '--due', '2026-09-16T00:00:00Z', '--origin', 'operator'] });
    expect(added.exitCode).toBe(0);
    const id = JSON.parse(added.stdout).id;
    const checked = await runScript('later.ts', { cwd: dir, env, args: ['check', path.join(dir, '.hermit'), id] });
    expect(checked.exitCode).toBe(0);
    const { exit, output, timed_out } = JSON.parse(checked.stdout);
    const direct = await runEvidence(cmd, dir, timeoutMs / 1000);
    expect(JSON.stringify(direct)).toBe(JSON.stringify({ exit, output, timed_out }));
  }));
}

for (const timeout of [false, true]) {
  test(`shared runner stops background processes after ${timeout ? 'timeout' : 'exit'}`, withDir(async dir => {
    const duration = 3000000 + process.pid * 2 + Number(timeout);
    const command = [
      `sleep ${duration} &`,
      'child=$!',
      'until ps -o args= -p "$child" | grep -q "^sleep "; do :; done',
      timeout ? 'while :; do :; done' : 'printf evidence',
    ].join('\n');
    const result = await runEvidence(command, dir, timeout ? 1 : 30);
    expect(result.timed_out).toBe(timeout);
    if (!timeout) expect(result).toEqual({ exit: 0, output: 'evidence', timed_out: false });
    // SIGKILL to the group is delivered asynchronously; under CI load the child can still be
    // listed for a moment after runEvidence returns.
    for (let i = 0; i < 100 && processRunning(`sleep ${duration}`); i++) await Bun.sleep(20);
    expect(processRunning(`sleep ${duration}`)).toBe(false);
  }));
}
