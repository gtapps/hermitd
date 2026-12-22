import { deployedMount, docker, probe, runtimeProblem } from './docker-runtime';

type DoctorCheck = {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  diagnosis?: string;
  fix?: string;
  installed_version?: string;
};

function inspect(cid: string, format: string): string {
  const result = docker(['inspect', '--format', format, cid]);
  if (result.exitCode !== 0) throw new Error(result.output.slice(0, 300) || `docker inspect exited ${result.exitCode}`);
  return result.stdout;
}

async function containerCheck(cid: string): Promise<DoctorCheck> {
  const details: string[] = [];
  try {
    const [status, code, restarts] = inspect(cid, '{{.State.Status}} {{.State.ExitCode}} {{.RestartCount}}').split(' ');
    details.push(`Container is ${status} (exit ${code}, ${restarts} restarts)`);
  } catch (error) {
    details.push(`Could not inspect container: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const lines = (await Bun.stdin.text()).trimEnd().split(/\r?\n/).slice(-20);
    details.push(...lines.filter(Boolean).map(line => line.slice(0, 300)));
  } catch (error) {
    details.push(`Could not read container logs: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { id: 'container', status: 'fail', detail: details.join('\n') };
}

function imageCheck(cid: string): DoctorCheck {
  const id = 'image';
  try {
    const image = inspect(cid, '{{.Image}}');
    if (!image) return { id, status: 'warn', detail: 'No image ID found for the container' };

    const bun = probe(image, 'bun --version');
    const claude = probe(image, 'claude --version');
    const installed_version = claude.exitCode === 0 ? claude.stdout.match(/[0-9.]+/)?.[0] : undefined;
    if (bun.exitCode === 0) {
      const problem = runtimeProblem(image, bun.stdout, deployedMount(cid));
      if (problem) return { id, status: 'fail', detail: problem.detail, diagnosis: problem.diagnosis,
        ...(problem.rebuild && process.argv[3] !== 'custom' ? { fix: 'rebuild', installed_version } : {}) };
    }
    if (bun.exitCode === 0 && claude.exitCode === 0) {
      return { id, status: 'ok', detail: `bun ${bun.stdout}; claude ${claude.stdout}` };
    }

    const failures = [];
    if (bun.exitCode !== 0) failures.push(`bun --version (exit ${bun.exitCode}): ${bun.output.slice(0, 300)}`);
    if (claude.exitCode !== 0) failures.push(`claude --version (exit ${claude.exitCode}): ${claude.output.slice(0, 300)}`);
    return {
      id, status: 'fail', diagnosis: failures.join('\n'), detail: failures.join('\n') + '\n`hermitd doctor --fix` rebuilds the image',
      fix: 'rebuild', installed_version,
    };
  } catch (error) {
    return { id, status: 'warn', detail: error instanceof Error ? error.message : String(error) };
  }
}

export {};

const cid = process.argv[2] ?? '';
console.log(JSON.stringify({ checks: [await containerCheck(cid), imageCheck(cid)] }));
