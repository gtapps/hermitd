/**
 * Which folder spelling a project's Docker agent runs under. Compose takes the project name, and
 * so the container and volume names, from the folder text it was started with. A link and the real
 * folder therefore name two different agents, and the wrong one has an empty volume. Every host
 * command asks here, and nothing renames a Compose project.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isContainer } from './container';
import { inside, storeDir } from './credproxy';
import { writeFileAtomic } from './md-write';
import { realOr } from './plugin-install';

/** Docker did not answer, so whether an agent exists is unknown. */
export class DockerUnavailable extends Error {}

/**
 * A Compose project's containers, by the real path of their working-dir label. The label holds the
 * folder as it was typed at start. Throws DockerUnavailable when Docker cannot answer.
 */
export function projectContainers(project: string, args: string[] = []): { id: string; dir: string }[] {
  const result = spawnSync('docker', ['ps', ...args, '--format', '{{.ID}}\t{{.Label "com.docker.compose.project.working_dir"}}'],
    { env: { ...process.env }, encoding: 'utf8', timeout: 10000 });
  if (result.error || result.status !== 0) {
    throw new DockerUnavailable(`Docker did not answer: ${result.error?.message || result.stderr.trim() || `docker ps exit ${result.status}`}`);
  }
  const real = realOr(project);
  return result.stdout.split('\n').flatMap(line => {
    const [id, dir] = line.split('\t');
    return id && dir && (dir === project || realOr(dir) === real) ? [{ id, dir }] : [];
  });
}

const AGENT = ['--filter', 'label=com.docker.compose.service=hermit'];
export const runningAgents = (project: string) => projectContainers(project, AGENT);

// The last folder a host command found the agent under, so a stop from one spelling and a start
// from the other keep the volume. Host-only: an agent that could write it could pick the volume.
function recordFile(project: string): string { return path.join(storeDir(project, undefined, 'approvals'), 'docker-folder'); }

function recordedFolder(project: string): string | undefined {
  try {
    const file = fs.realpathSync(recordFile(project));
    const real = fs.realpathSync(project);
    const dir = fs.readFileSync(file, 'utf8');
    return !inside(file, real) && fs.realpathSync(dir) === real ? dir : undefined;
  } catch { return; }
}

/** Best effort: an unwritable home never blocks the command itself. */
function recordFolder(project: string, dir: string): void {
  try {
    if (dir === recordedFolder(project)) return;
    const file = recordFile(project);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (!inside(realOr(path.dirname(file)), realOr(project))) writeFileAtomic(file, dir, 0o600);
  } catch {}
}

/**
 * The folder to name to Docker: the running agent's, else a stopped container's, else the recorded
 * one. Undefined for an agent Docker has not seen. Two running agents share one state folder, so a
 * command refuses to guess; `typed` lets a stop pick the one whose folder it was run from.
 */
export function dockerFolder(project: string, typed?: string): string | undefined {
  if (isContainer()) return;
  let found: { dir: string }[];
  try {
    found = runningAgents(project);
    if (!found.length) found = projectContainers(project, ['-a', ...AGENT]);
  } catch (error) {
    // With no record, a guess could start an empty agent.
    const recorded = recordedFolder(project);
    if (recorded) return recorded;
    throw error;
  }
  const dirs = [...new Set(found.map(container => container.dir))];
  if (dirs.length > 1) {
    if (typed && dirs.includes(typed)) return typed;
    throw new Error(`More than one Docker agent exists for this folder, started as ${dirs.join(' and ')}. Keep one. In the folder of the other, run: hermitd stop`);
  }
  if (!dirs.length) return recordedFolder(project);
  recordFolder(project, dirs[0]);
  return dirs[0];
}
