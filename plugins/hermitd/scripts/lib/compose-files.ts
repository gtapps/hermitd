import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appliedSet, approveProject, composeNames, contextsName } from './approval';
import { printJson } from './cli';
import { isContainer } from './container';
import { dockerFolder } from './docker-folder';
import { UPDATE_PROMPT_TIMEOUT_MS } from './terminal-prompt';

/**
 * Select the stack in precedence order; operator overrides win. `folder` is the spelling Docker
 * knows the project by; leave it out unless the caller already holds it.
 */
export function composeFiles(projectRoot: string, folder = dockerFolder(projectRoot) ?? projectRoot,
  set = isContainer() ? undefined : appliedSet(projectRoot)): string[] {
  const source = set ?? folder;
  const [base, ...overlays] = composeNames;
  const optional = overlays.map(file => path.join(source, file)).filter(full => fs.existsSync(full));
  const files = [path.join(source, base), ...optional];
  if (set) files.push(path.join(set, contextsName));
  const args = files.flatMap(full => ['-f', full]);
  return set ? ['--project-directory', folder, '--env-file', path.join(set, '.env'), ...args] : args;
}

/** The approved set a host call runs against: the pinned one, else the applied one. Containers have none. */
export const findSet = (project: string, pinned: string | undefined): string | undefined =>
  isContainer() ? undefined : pinned || appliedSet(project);

/**
 * The `docker compose` argv and added environment for one call. With no pinned
 * set the host resolves the applied set on each call.
 */
export function composeInvocation(project: string, pinned: string | undefined, args: string[]): { argv: string[]; env: Record<string, string> } {
  const set = findSet(project, pinned);
  const config = JSON.parse(fs.readFileSync(path.join(set ?? project, '.hermit/config.json'), 'utf8'));
  return {
    argv: ['docker', 'compose', ...composeFiles(project, project, set), ...args],
    env: {
      HERMIT_BROWSER: config.browser?.enabled === false ? '0' : '1',
      HERMIT_TRANSCRIPTION: config.transcription?.enabled === false ? '0' : '1',
    },
  };
}

if (import.meta.main) {
  const [project, pinned, ...args] = process.argv.slice(2);
  const container = isContainer();
  if (args[0] === '--approve') {
    if (container) {
      printJson({ error: 'host_only' });
      process.exitCode = 1;
    } else {
      try {
        const result = await approveProject(project, { timeoutMs: UPDATE_PROMPT_TIMEOUT_MS });
        if (result.applied) fs.writeSync(3, result.applied);
        process.exitCode = result.code;
      } catch (error) {
        console.error('[hermit] ' + (error instanceof Error ? error.message : String(error)));
        process.exitCode = 1;
      }
    }
  } else {
    const set = findSet(project, pinned);
    if (args[0] === '--find-set') {
      if (set) console.log(set);
      process.exit(0);
    }
    const print = args[0] === '--print';
    const { argv, env } = composeInvocation(project, set, print ? args.slice(1) : args);
    if (print) {
      // NUL-delimited: the docker argv, an empty field, then the env pairs.
      process.stdout.write([...argv, '', ...Object.entries(env).map(([k, v]) => `${k}=${v}`)].map(f => f + '\0').join(''));
      process.exit(0);
    }
    const result = spawnSync(argv[0], argv.slice(1), { cwd: project, stdio: 'inherit', env: { ...process.env, ...env } });
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
  }
}
