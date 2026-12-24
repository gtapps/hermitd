/**
 * Bun flags for a hook and for what it starts. Without them Bun reads `.env` and `bunfig.toml`
 * from the working directory, so a project file could change what a hook sees or keep it from
 * running. A child does not inherit them. `hooks/hooks.json` in every plugin repeats them,
 * and tests/hook-registration-form.test.ts holds it to this list.
 */
export const ISOLATED_BUN = ['--no-install', '--no-env-file', '--config=/dev/null'];

/** The `args` of every `bun` hook. */
export const hookArgs = (script: string): string[] => [...ISOLATED_BUN, script];
