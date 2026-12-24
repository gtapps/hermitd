// Imported first by the start script and the watchdog, so every other module and child process
// sees the project's values and none of the names not taken from its files. On a host
// hermitd-exec.sh runs both without Bun's own `.env` loading, which would hide where a value came from.
import { applyProjectEnv, dropBlockedProjectEnv, readProjectEnv } from './project-env';

// Read twice: a parent may have loaded a name that picks the files.
dropBlockedProjectEnv(process.env, readProjectEnv(process.cwd()));
export const project = readProjectEnv(process.cwd());
for (const [name, value] of Object.entries(project.session)) process.env[name] ??= value;
/** What the launcher provided, before the project's values. */
export const launcherEnv = { ...process.env };
/** The defaults that came from the files and not from the launcher. */
export const projectDefaults = applyProjectEnv(process.env, project);
