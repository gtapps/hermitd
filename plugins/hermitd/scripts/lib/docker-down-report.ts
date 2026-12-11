type DoctorCheck = {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  fix?: string;
  installed_version?: string;
};

const TIMEOUT_MS = 20_000;
// Tests shorten only the image probe to sit out a hung one; production keeps 20s.
const PROBE_TIMEOUT_MS = Number(process.env.HERMIT_DOCKER_PROBE_TIMEOUT_MS) || TIMEOUT_MS;

function docker(args: string[], timeoutMs = TIMEOUT_MS) {
  const result = Bun.spawnSync(['docker', ...args], { timeout: timeoutMs, stderr: 'pipe' });
  if (result.exitedDueToTimeout) throw new Error(`Docker command timed out after ${timeoutMs / 1000} seconds`);
  const stdout = result.stdout.toString().trim();
  const output = [stdout, result.stderr.toString().trim()].filter(Boolean).join('\n');
  return { exitCode: result.exitCode, stdout, output };
}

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

    const probe = (command: string) => {
      // The timeout kills only the docker client, so a hung probe's container is removed by name.
      const name = `hermitd-probe-${crypto.randomUUID()}`;
      let result;
      try {
        result = docker(['run', '--rm', '--name', name, '--pull', 'never', '--network', 'none', '--entrypoint', 'sh', image, '-c', command], PROBE_TIMEOUT_MS);
      } catch (error) {
        Bun.spawnSync(['docker', 'rm', '-f', name], { timeout: TIMEOUT_MS, stdout: 'ignore', stderr: 'ignore' });
        throw error;
      }
      if (result.exitCode === 125 || result.exitCode === null) {
        throw new Error(`${command}: ${result.output.slice(0, 300) || `docker run exited ${result.exitCode}`}`);
      }
      return result;
    };
    const bun = probe('bun --version');
    const claude = probe('claude --version');
    if (bun.exitCode === 0 && claude.exitCode === 0) {
      return { id, status: 'ok', detail: `bun ${bun.stdout}; claude ${claude.stdout}` };
    }

    const failures = [];
    if (bun.exitCode !== 0) failures.push(`bun --version (exit ${bun.exitCode}): ${bun.output.slice(0, 300)}`);
    if (claude.exitCode !== 0) failures.push(`claude --version (exit ${claude.exitCode}): ${claude.output.slice(0, 300)}`);
    const installed_version = claude.exitCode === 0 ? claude.stdout.match(/[0-9.]+/)?.[0] : undefined;
    return {
      id, status: 'fail', detail: failures.join('\n') + '\n`hermitd doctor --fix` rebuilds the image',
      fix: 'rebuild', installed_version,
    };
  } catch (error) {
    return { id, status: 'warn', detail: error instanceof Error ? error.message : String(error) };
  }
}

export {};

const cid = process.argv[2] ?? '';
console.log(JSON.stringify({ checks: [await containerCheck(cid), imageCheck(cid)] }));
