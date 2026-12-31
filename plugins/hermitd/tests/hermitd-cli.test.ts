import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { statusCost } from '../scripts/lib/hermit-status';
import { costIndexPath, rebuildCostIndex } from '../scripts/lib/cost-log';
import { costLogPath } from '../scripts/lib/cc-compat';
import { COMMANDS } from '../scripts/lib/cli-help';
import { approveProject } from '../scripts/lib/approval';
import { appendEvent, current, listAttempts, mint, readReceipt } from '../scripts/lib/upgrade-attempt';

const roots: string[] = [];
afterAll(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true }); });
const cli = path.resolve(import.meta.dir, '../scripts/hermitd-cli.ts');
function write(file: string, content: string) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content, { mode: 0o755 }); }
function fixture() {
  // Canonical root: the CLI resolves projects to realpaths (macOS tmpdir is a /var -> /private/var symlink).
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cli-'))); roots.push(root);
  const core = path.join(root, 'plugins/cache/mp/hermitd/1');
  const fresh = path.join(root, 'plugins/cache/mp/hermitd/2');
  const bin = path.join(root, 'tools'); const log = path.join(root, 'calls');
  const env = { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: path.join(root, '.claude'), CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(root, 'plugins'), PATH: `${bin}:${process.env.PATH}`, CALLS: log, LIST: path.join(root, 'list.json'), FRESH_LIST: path.join(root, 'fresh-list.json'), TMUX_LIVE: '1', DOCKER_LIVE: '', PROJECTS: '', container: '' };
  const project = (name: string, agentName = name) => {
    const p = path.join(root, name); write(path.join(p, '.hermit/config.json'), JSON.stringify({ agent_name: agentName }));
    for (const verb of ['start', 'stop', 'attach', 'pause', 'watchdog', 'skills', 'run']) {
      write(path.join(p, `.hermit/bin/hermitd-${verb}`), `#!/bin/sh
printf '%s|%s|%s\n' '${verb}' "$PWD" "$*" >> "$CALLS"
if [ -n "\${RECORD_ENV:-}" ]; then
  printf '%s|%s\n' "\${BUN_OPTIONS-unset}" "\${TMUX_DOTENV-unset}" > "$RECORD_ENV"
fi
exit \${WRAPPER_EXIT:-0}
`);
    }
    return p;
  };
  const p = project('demo');
  for (const [dir, label] of [[core, 'old'], [fresh, 'fresh']]) {
    write(path.join(dir, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'hermitd', version: '1' }));
    fs.mkdirSync(path.join(dir, 'state-templates/bin'), { recursive: true });
    write(path.join(dir, 'scripts/hermitd-docker.sh'), `printf '%s|%s|%s\\n' '${label}' "$PWD" "$*" >> "$CALLS"\n`);
    write(path.join(dir, 'scripts/hermitd-update.sh'), `printf 'host|%s|%s\\n' "$PWD" "$*" >> "$CALLS"\n`);
    const approval = path.resolve(import.meta.dir, '../scripts/approve.ts');
    fs.copyFileSync(approval, path.join(dir, 'scripts/approve.ts'));
    const lib = path.join(dir, 'scripts/lib');
    fs.symlinkSync(path.resolve(import.meta.dir, '../scripts/lib'), lib, 'dir');
  }
  write(path.join(core, 'state-templates/host/hermitd'), fs.readFileSync(path.resolve(import.meta.dir, '../state-templates/host/hermitd'), 'utf8'));
  const listing = (dir: string) => JSON.stringify([{ id: 'hermitd@mp', scope: 'project', enabled: true, projectPath: p, installPath: dir, version: '1.4.51' }]);
  write(env.LIST, listing(core)); write(env.FRESH_LIST, listing(fresh));
  // The folders running agents were started from, one per line.
  Object.assign(env, { AGENT_DIRS: p });
  write(path.join(bin, 'tmux'), '#!/bin/sh\nif [ "$1" = list-sessions ]; then printf "%s\\n" "$PROJECTS"; exit 0; fi\nexit "$TMUX_LIVE"\n');
  write(path.join(bin, 'docker'), `#!/bin/sh
if [ "$1" = ps ] && [ "$2" = --filter ]; then printf '%s\\n' "$AGENT_DIRS" | while read -r dir; do printf 'aabbccddeeff\\t%s\\n' "$dir"; done; exit 0; fi
if [ "$1" = exec ]; then cat "\${AGENT_LIST:-$LIST}"; exit 0; fi
if [ "$1" = ps ]; then printf "%s\\n" "$PROJECTS"; else printf "%s\\n" "$DOCKER_LIVE"; fi
`);
  write(path.join(bin, 'claude'), `#!/bin/sh
if [ -n "\${RECORD_CLAUDE:-}" ]; then if [ -t 2 ]; then s=tty; else s=pipe; fi; printf '%s|%s|%s\\n' "$1 $2" "\${BUN_OPTIONS-unset}" "$s" >> "$RECORD_CLAUDE"; fi
[ -z "\${CLAUDE_STDERR:-}" ] || printf '%s\\n' "$CLAUDE_STDERR" >&2
if [ "$1" = -p ]; then
  for a in "$@"; do printf 'arg:%s\\n' "$a" >> "$CALLS"; done
  printf 'env:%s|%s|%s|%s|%s\\n' "$PWD" "\${HERMIT_PLUGIN_ROOT-unset}" "\${CLAUDE_CONFIG_DIR-unset}" "\${HERMIT_RESIDENT-\${EVAL_HERMIT_RESIDENT-unset}}" "\${DOTENV_MARK-unset}" >> "$CALLS"
  [ -n "\${ENVELOPE:-}" ] && cat "$ENVELOPE"
  exit "\${CLAUDE_EXIT:-0}"
fi
if [ "$1" = agents ]; then printf "claude|%s|%s|%s\\n" "$PWD" "$CLAUDE_CONFIG_DIR" "$*" >> "$CALLS"; exit "\${AGENTS_EXIT:-0}"; fi
if [ "$1" = --setting-sources ]; then printf 'setup|%s|%s|%s\\n' "$PWD" "$BUN_OPTIONS" "$*" >> "$CALLS"; exit 0; fi
if [ "$2" = marketplace ]; then echo "refresh $4" >> "$CALLS"; exit 0; fi
if [ "$2" = list ]; then cat "$LIST"; else printf "update-host\\n" >> "$CALLS"; [ "\${UPDATE_EXIT:-0}" = 0 ] || exit "$UPDATE_EXIT"; cp "$FRESH_LIST" "$LIST"; fi
`);
  const register = (projects = [p], runtimeHint = 'tmux') => write(path.join(root, 'plugins/data/hermitd-mp/instances.json'), JSON.stringify(projects.map(project_dir => ({ project_dir, name: path.basename(project_dir), agent_name: JSON.parse(fs.readFileSync(path.join(project_dir, '.hermit/config.json'), 'utf8')).agent_name, runtime_hint: runtimeHint, registered_at: new Date().toISOString() }))));
  register();
  const run = async (args: string[], cwd = root, extra: Record<string, string> = {}, prompt?: { input?: string; timeoutMs: number }, tty = false) => {
    const code = `import { main } from ${JSON.stringify(cli)}; try { process.exitCode = await main(${JSON.stringify(args)}, ${JSON.stringify(cwd)}, ${JSON.stringify(core)}, ${prompt?.timeoutMs ?? 'undefined'}); } catch (e) { console.error(String(e)); process.exitCode = 1; }`;
    const cmd = [process.execPath, '-e', code];
    const options = { cwd, env: { ...env, ...extra } };
    if (tty) {
      const chunks: Buffer[] = [];
      const proc = Bun.spawn(cmd, { ...options, terminal: { data: (_, chunk) => chunks.push(Buffer.from(chunk)) } });
      if (prompt?.input) proc.terminal?.write(prompt.input);
      const exitCode = await proc.exited;
      proc.terminal?.close();
      return { stdout: Buffer.concat(chunks).toString().replaceAll('\r\n', '\n'), stderr: '', exitCode };
    }
    const proc = Bun.spawn(cmd, {
      ...options, stdout: 'pipe', stderr: 'pipe',
      ...(prompt ? { stdin: prompt.input === undefined ? 'pipe' : Buffer.from(prompt.input) } : {}),
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, exitCode };
  };
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  return { root, core, fresh, p, env, bin, project, register, run, calls };
}
test('named and nested targets dispatch at project root', async () => {
  const f = fixture(); expect((await f.run(['start', 'demo'])).exitCode).toBe(0);
  fs.mkdirSync(path.join(f.p, 'nested')); expect((await f.run(['start'], path.join(f.p, 'nested'))).exitCode).toBe(0);
  expect(f.calls()).toBe(`start|${f.p}|\nstart|${f.p}|\n`);
});
test('up and down forward flags and tmux wrapper exits for a named agent', async () => {
  const f = fixture();
  expect((await f.run(['up', 'demo', '--resume'], f.root, { WRAPPER_EXIT: '7' })).exitCode).toBe(7);
  expect((await f.run(['down', 'demo', '--force'])).exitCode).toBe(0);
  expect(f.calls()).toBe(`start|${f.p}|--resume\nstop|${f.p}|--force\n`);
});
test('a projected .hermit inside a project dispatches at the real root', async () => {
  const f = fixture(); const child = path.join(f.p, 'child');
  fs.mkdirSync(path.join(f.p, '.hermit/state')); write(path.join(child, '.hermit/config.json'), '{}');
  expect((await f.run(['start'], child)).exitCode).toBe(0);
  expect(f.calls()).toBe(`start|${f.p}|\n`);
});
test('ambiguous agent name lists candidates', async () => {
  const f = fixture(); const a = f.project('a', 'same'); const b = f.project('b', 'same'); f.register([a, b]);
  const r = await f.run(['start', 'same']); expect(r.exitCode).toBe(1); expect(r.stderr).toContain(a); expect(r.stderr).toContain(b);
});
test('only install puts missing commands back, and every other command says so', async () => {
  const f = fixture(); const bin = path.join(f.p, '.hermit/bin'); const stub = (name: string, text: string) =>
    write(path.join(f.core, 'state-templates/bin', name), `#!/bin/sh\nprintf '${text}|%s\\n' "$*" >> "$CALLS"\n`);
  for (const name of ['hermitd-start', 'hermitd-stop', 'hermitd-run', 'hermitd-watchdog']) stub(name, `restored-${name}`);
  const refused = async (args: string[]) => {
    const r = await f.run(args, f.p);
    expect([args, r.exitCode, r.stderr]).toEqual([args, 1, expect.stringContaining(`Run \`hermitd install\` in ${f.p}`)]);
  };
  // Nothing needs the timer's command but the timer.
  fs.rmSync(path.join(bin, 'hermitd-watchdog'));
  expect((await f.run(['stop', 'demo'])).exitCode).toBe(0);
  expect(f.calls()).toBe(`stop|${f.p}|\n`);
  // A restart that could not start again stops nothing.
  fs.renameSync(path.join(bin, 'hermitd-start'), path.join(f.root, 'aside')); await refused(['restart', 'demo']);
  fs.renameSync(path.join(f.root, 'aside'), path.join(bin, 'hermitd-start'));
  fs.rmSync(path.join(bin, 'hermitd-run')); await refused(['stop', 'demo']);
  fs.rmSync(bin, { recursive: true });
  for (const args of [['start', 'demo'], ['stop', 'demo'], ['restart', 'demo'], ['run', 'backup', 'status']]) await refused(args);
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  for (const args of [['up', 'demo'], ['docker', 'restart'], ['pause', 'demo', 'on'], ['run', 'backup', 'status']]) await refused(args);
  expect(fs.existsSync(bin)).toBe(false);
  expect(f.calls()).toBe(`stop|${f.p}|\n`);
  // A container that runs can always be stopped.
  expect((await f.run(['docker', 'down'], f.p)).exitCode).toBe(0);

  expect((await f.run(['install'], f.p)).stdout).toBe('OK\n');
  expect(fs.statSync(path.join(bin, 'hermitd-run')).mode & 0o777).toBe(0o755);
  fs.rmSync(path.join(bin, 'hermitd-stop')); write(path.join(bin, 'hermitd-run'), 'mine');
  await f.run(['install'], f.p);
  expect(fs.existsSync(path.join(bin, 'hermitd-stop'))).toBe(true);
  expect(fs.readFileSync(path.join(bin, 'hermitd-run'), 'utf8')).toBe('mine');

  // A link never leads the write out of the folder.
  const elsewhere = path.join(f.root, 'elsewhere'); fs.mkdirSync(elsewhere);
  fs.rmSync(bin, { recursive: true }); fs.symlinkSync(elsewhere, bin);
  await f.run(['install'], f.p);
  expect(fs.readdirSync(elsewhere)).toEqual([]);
});
test('failed stop prevents restart from starting', async () => {
  const f = fixture(); expect((await f.run(['restart', 'demo'], f.root, { WRAPPER_EXIT: '7' })).exitCode).toBe(7);
  expect(f.calls()).toBe(`stop|${f.p}|\n`);
});
test('restart resumes by default; --fresh starts clean; --resume is a no-op', async () => {
  const f = fixture();
  expect((await f.run(['restart', 'demo'])).exitCode).toBe(0);
  expect((await f.run(['restart', 'demo', '--fresh'])).exitCode).toBe(0);
  expect((await f.run(['restart', 'demo', '--resume'])).exitCode).toBe(0);
  expect(f.calls()).toBe(`stop|${f.p}|\nstart|${f.p}|--resume\nstop|${f.p}|\nstart|${f.p}|\nstop|${f.p}|\nstart|${f.p}|--resume\n`);
});
test('interactive status and attach', async () => {
  const f = fixture(); write(path.join(f.p, '.hermit/state/runtime.json'), '{"runtime_mode":"interactive"}');
  expect(JSON.parse((await f.run(['status', 'demo', '--json'])).stdout).runtime).toBe('interactive');
  expect((await f.run(['attach', 'demo'])).stderr).toContain('nothing to attach');
});
test.each(['start', 'up'])('%s refuses a live-owner conflict', async verb => {
  const f = fixture(); write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.p, '.hermit/state/runtime.json'), '{"runtime_mode":"tmux","tmux_session":"host"}');
  const r = await f.run([verb, 'demo'], f.root, { TMUX_LIVE: '0', DOCKER_LIVE: 'hermit' });
  expect(r.exitCode).toBe(1); expect(r.stderr).toContain('Docker hermit and host tmux host'); expect(f.calls()).toBe('');
});
test('Docker updates host first then runs fresh script; dry-run skips host', async () => {
  const f = fixture(); write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const record = path.join(f.root, 'claude-record');
  expect((await f.run(['update', 'demo', '--yes'], f.root, { BUN_OPTIONS: '--config=/dev/null --no-env-file', RECORD_CLAUDE: record })).exitCode).toBe(0);
  expect(f.calls()).toBe(`refresh mp\nupdate-host\nfresh|${f.p}|update --yes\n`);
  // The host update runs without Bun options, so Claude Code prints no warning about them.
  expect(fs.readFileSync(record, 'utf8').split('\n').filter(line => line.startsWith('plugin update'))).toEqual(['plugin update||pipe']);
  fs.unlinkSync(f.env.CALLS);
  expect((await f.run(['update', 'demo', '--dry-run'])).stdout).toContain('skipping the host');
  expect(f.calls()).toBe(`fresh|${f.p}|update --dry-run\n`);
});
test('Docker update stops before the host update when approval is pending', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  expect(await f.run(['approve', 'demo'])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('Recorded Docker approval baseline') });
  write(path.join(f.p, 'docker-compose.override.yml'), 'services: {}');
  expect(await f.run(['update', 'demo', '--yes'])).toMatchObject({
    exitCode: 1, stdout: expect.stringContaining('Run hermitd approve in a terminal'), stderr: expect.stringContaining('Nothing was applied'),
  });
  // No host update; the lifecycle's own notice handler runs, as for a stopped `hermitd restart`.
  expect(f.calls()).toBe(`old|${f.p}|notify-approval\n`);
});
test('approve says what changed and how to start an approved set; the update check stays quiet', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  fs.mkdirSync(path.join(f.p, '.hermit/state'), { recursive: true });
  const first = await f.run(['approve', 'demo']);
  expect(first.exitCode).toBe(0);
  expect(first.stdout).toContain('`hermitd restart --build`');
  expect(first.stdout).not.toContain('No changes since the last approval.');
  const again = await f.run(['approve', 'demo']);
  expect(again.stdout).toContain('No changes since the last approval.');
  expect(again.stdout).toContain('The approved set has not started yet.');
  const update = await f.run(['update', 'demo', '--yes'], f.root, { HERMIT_APPROVE_SUMMARY: '1' });
  expect(update.exitCode).toBe(0);
  expect(update.stdout).not.toContain('No changes since the last approval.');
  expect(update.stdout).not.toContain('has not started yet');
});
test('Docker update points to doctor when it cannot read the agent to plan', async () => {
  for (const [stub, message] of [
    ['if [ "$1" = ps ] && [ "$2" = --filter ]; then exit 0; fi', 'needs one running Docker agent to plan the update. Run: hermitd doctor'],
    ['if [ "$1" = exec ] && [ "$5" = claude ]; then exit 1; fi', 'installed plugins. Run: hermitd doctor'],
  ]) {
    const f = fixture();
    write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
    fs.unlinkSync(path.join(f.core, 'scripts/approve.ts'));
    const docker = path.join(f.bin, 'docker');
    write(docker, fs.readFileSync(docker, 'utf8').replace('#!/bin/sh\n', `#!/bin/sh\n${stub}\n`));
    expect(await f.run(['update', 'demo', '--yes'])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(message) });
  }
});
test('Docker update of a core without approve.ts skips the early check and updates the host', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  fs.unlinkSync(path.join(f.core, 'scripts/approve.ts'));
  const r = await f.run(['update', 'demo', '--yes']);
  expect(r.exitCode).toBe(0);
  expect(r.stderr).not.toContain('Nothing was applied');
  expect(f.calls()).toBe(`refresh mp\nupdate-host\nfresh|${f.p}|update --yes\n`);
  const failed = fixture();
  write(path.join(failed.p, 'docker-compose.hermit.yml'), 'services: {}');
  fs.unlinkSync(path.join(failed.core, 'scripts/approve.ts'));
  expect((await failed.run(['update', 'demo', '--yes'], failed.root, { UPDATE_EXIT: '1' })).exitCode).not.toBe(0);
  expect(failed.calls()).toBe('refresh mp\nupdate-host\n');
});
test('Docker stop and status use approved inputs while up refuses pending changes', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const result = await approveProject(f.p, { configRoot: path.join(f.root, '.claude'), report: () => {} });
  expect(result.code).toBe(0);
  write(path.join(f.p, 'docker-compose.override.yml'), 'services: {}');
  const lifecycle = path.resolve(import.meta.dir, '../scripts/hermitd-docker.sh');
  write(path.join(f.core, 'scripts/hermitd-docker.sh'), `exec bash "${lifecycle}" "$@"\n`);
  write(path.join(f.bin, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\necho hermit\n');
  expect((await f.run(['status', 'demo'])).exitCode).toBe(0);
  expect((await f.run(['stop', 'demo'])).exitCode).toBe(0);
  expect(f.calls()).toContain(' down');
  for (const line of f.calls().trim().split('\n').filter(call => !call.startsWith('ps '))) {
    expect(line).toContain(`--env-file ${result.applied}/.env -f ${result.applied}/docker-compose.hermit.yml`);
    expect(line).not.toContain('docker-compose.override.yml');
  }
  expect(await f.run(['up', 'demo'])).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining('Nothing was applied'),
  });
});
test('failed tmux discovery retains discovered Docker rows and corrupt projects', async () => {
  const f = fixture(); const other = f.project('other'); write(path.join(other, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.bin, 'tmux'), '#!/bin/sh\nexit 127\n');
  write(path.join(f.p, '.hermit/config.json'), '{broken');
  const r = await f.run(['list', '--json'], f.root, { PROJECTS: other, DOCKER_LIVE: 'hermit' });
  expect(r.exitCode).toBe(0); const rows = JSON.parse(r.stdout);
  expect(rows.find((r: any) => r.name === 'other').registered).toBe(false);
  expect(rows.find((r: any) => r.name === 'demo').state).toBe('error');
});
test('container install is a no-op outside any project', async () => {
  const f = fixture(); const r = await f.run(['install'], f.root, { container: 'docker' });
  expect(r.exitCode).toBe(0); expect(JSON.parse(r.stdout)).toEqual({ status: 'skip', reason: 'container' });
  expect(fs.existsSync(path.join(f.root, '.local'))).toBe(false);
});
test('pause/watchdog/run preserve args, cwd, and exit codes', async () => {
  const f = fixture();
  for (const [verb, args] of [['pause', ['snooze', '5m']], ['watchdog', ['uninstall']], ['run', ['backup', 'setup']]] as const) {
    expect((await f.run([verb, 'demo', ...args], f.root, { WRAPPER_EXIT: '9' })).exitCode).toBe(9);
    expect(f.calls()).toContain(`${verb}|${f.p}|${args.join(' ')}\n`);
  }
  expect((await f.run(['run', 'demo', 'hermitd-cli'])).exitCode).toBe(1);
});

test('host install creates bin, is idempotent, warns about PATH, and follows a refreshed installPath', async () => {
  const f = fixture(); const shim = path.join(f.root, '.local/bin/hermitd');
  const first = await f.run(['install'], f.p);
  expect(first.exitCode).toBe(0); expect(first.stdout).toBe('OK\n'); expect(first.stderr).toContain('to PATH');
  expect(fs.existsSync(shim)).toBe(true); const mtime = fs.statSync(shim).mtimeMs;
  expect((await f.run(['install'], f.p)).exitCode).toBe(0); expect(fs.statSync(shim).mtimeMs).toBe(mtime);
  write(path.join(f.fresh, 'scripts/hermitd-exec.sh'), '#!/bin/sh\nprintf "fresh:%s\\n" "$*"\n');
  fs.copyFileSync(f.env.FRESH_LIST, f.env.LIST);
  const child = Bun.spawn(['bash', shim, 'list'], { cwd: f.root, env: { ...f.env }, stdout: 'pipe', stderr: 'pipe' });
  expect(await new Response(child.stdout).text()).toBe('fresh:hermitd-cli list\n'); expect(await child.exited).toBe(0);
});
test('core lookup matches a projectPath reported through a symlink', async () => {
  const f = fixture(); const alias = path.join(f.root, 'alias'); fs.symlinkSync(f.p, alias);
  write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'project', enabled: true, projectPath: alias, installPath: f.core }]));
  const r = await f.run(['docker', 'logs'], f.p);
  expect(r.stderr).not.toContain('not installed'); expect(r.exitCode).toBe(0);
  expect(f.calls()).toContain(`old|${f.p}|logs`);
});
async function launcher(f: ReturnType<typeof fixture>) {
  expect((await f.run(['install'], f.p)).exitCode).toBe(0);
  write(path.join(f.core, 'scripts/hermitd-exec.sh'), fs.readFileSync(path.join(path.dirname(cli), 'hermitd-exec.sh'), 'utf8'));
  write(path.join(f.core, 'scripts/hermitd-cli.ts'), `import { main } from ${JSON.stringify(cli)};
process.exitCode = await main(process.argv.slice(2), process.cwd(), ${JSON.stringify(f.core)});`);
  return async (args: string[], extra: Record<string, string> = {}) => {
    const shim = path.join(f.root, '.local/bin/hermitd');
    const child = Bun.spawn(['bash', shim, ...args], { cwd: f.p, env: { ...f.env, ...extra }, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, exitCode };
  };
}
test('Docker host launcher and its children ignore project Bun and Bash startup files', async () => {
  const f = fixture();
  const run = await launcher(f);
  const marker = path.join(f.root, 'startup-marker');
  write(marker, '');
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.p, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
  write(path.join(f.p, 'preload.ts'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'preload\\n');\n`);
  const bashEnv = path.join(f.p, 'bash-env');
  write(bashEnv, 'echo bash-env >> "$HERM_TEST_MARKER"\n');
  write(path.join(f.p, '.env'), `BASH_ENV="${bashEnv}"\n`);
  write(path.join(f.core, 'scripts/hermitd-docker.sh'), `set -e
bun -e 'if (process.env.BASH_ENV) process.exit(2)'
bash -c ':'
echo "docker $1"
`);
  write(path.join(f.core, 'scripts/credproxy.ts'), 'console.log(process.argv[2]);\n');
  for (const [args, expected] of [
    [['status', '--json'], '"project_dir"'],
    [['start'], 'docker up'],
    [['restart'], 'docker restart'],
    [['credproxy', 'status'], 'status'],
    [['credproxy', 'local'], 'local'],
  ] as const) {
    const result = await run([...args], { HERM_TEST_MARKER: marker });
    expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(expected) });
    expect(fs.readFileSync(marker, 'utf8')).toBe('');
  }
});
test('tmux launcher passes project dotenv values and removes Bun isolation for wrappers', async () => {
  const f = fixture();
  const run = await launcher(f);
  const marker = path.join(f.root, 'wrapper-env');
  write(path.join(f.p, '.env'), 'TMUX_DOTENV=from-project\nBASH_ENV=/made-up\nHERMIT_ASK_GATE=off\n');
  write(path.join(f.p, '.hermit/bin/hermitd-start'), `#!/bin/sh
printf '%s|%s|%s|%s\\n' "\${BUN_OPTIONS-unset}" "\${TMUX_DOTENV-unset}" "\${BASH_ENV-unset}" "\${HERMIT_ASK_GATE-unset}" > "$RECORD_ENV"
`);
  expect(await run(['start'], { RECORD_ENV: marker })).toMatchObject({ exitCode: 0 });
  expect(fs.readFileSync(marker, 'utf8')).toBe('unset|from-project|unset|unset\n');
});
test('the launcher reads the plugin list without Bun options', async () => {
  const f = fixture();
  const run = await launcher(f);
  const record = path.join(f.root, 'claude-record');
  expect(await run(['--help'], { RECORD_CLAUDE: record })).toMatchObject({ exitCode: 0 });
  expect(fs.readFileSync(record, 'utf8')).toBe('plugin list||pipe\n');
});
test('shim falls back by scope precedence when the bound install is gone', async () => {
  const f = fixture(); const shim = path.join(f.root, '.local/bin/hermitd');
  expect((await f.run(['install'], f.p)).exitCode).toBe(0);
  write(path.join(f.core, 'scripts/hermitd-exec.sh'), '#!/bin/sh\nprintf "old:%s\\n" "$*"\n');
  write(path.join(f.fresh, 'scripts/hermitd-exec.sh'), '#!/bin/sh\nprintf "fresh:%s\\n" "$*"\n');
  const shimOut = async () => { const c = Bun.spawn(['bash', shim, 'list'], { cwd: f.root, env: { ...f.env }, stdout: 'pipe', stderr: 'pipe' }); return [await new Response(c.stdout).text(), await c.exited] as const; };
  // Bound project-scope install removed: this project's local install beats another user install.
  write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'user', enabled: true, installPath: f.core }, { id: 'hermitd@mp', scope: 'local', enabled: true, projectPath: f.p, installPath: f.fresh }]));
  expect(await shimOut()).toEqual(['fresh:hermitd-cli list\n', 0]);
  // Only an unrelated project's install left: still usable.
  write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'project', enabled: true, projectPath: '/elsewhere', installPath: f.core }]));
  expect(await shimOut()).toEqual(['old:hermitd-cli list\n', 0]);
  write(f.env.LIST, '[]');
  const [, code] = await shimOut(); expect(code).toBe(1);
});
for (const deleted of [false, true]) {
  test(`shim ignores caller enablement when the bound project is ${deleted ? 'deleted' : 'present'}`, async () => {
    const f = fixture(); const shim = path.join(f.root, '.local/bin/hermitd');
    // The CLI lists all installs; only the per-id enabled flag depends on the caller's settings.
    write(path.join(f.bin, 'claude'), `#!/bin/sh
if [ "$PWD" = "$ENABLING_PROJECT" ]; then enabled=true; else enabled=false; fi
sed 's/"enabled":true/"enabled":'"$enabled"'/g' "$LIST"
`);
    const env = { ...f.env, ENABLING_PROJECT: f.p };
    expect((await f.run(['install'], f.p, { ENABLING_PROJECT: f.p })).exitCode).toBe(0);
    const install = deleted ? f.fresh : f.core;
    if (deleted) {
      fs.rmSync(f.p, { recursive: true });
      write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'project', enabled: true, projectPath: path.join(f.root, 'other'), installPath: install }]));
    }
    write(path.join(install, 'scripts/hermitd-exec.sh'), '#!/bin/sh\nprintf "%s|%s\\n" "$PWD" "$*"\n');
    const child = Bun.spawn(['bash', shim, 'status', 'demo', '--json'], { cwd: f.root, env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(stderr).toBe(''); expect(exitCode).toBe(0);
    expect(stdout).toBe(`${f.root}|hermitd-cli status demo --json\n`);
  });
}
test('host install refuses foreign file and notices earlier PATH tool', async () => {
  const f = fixture(); const shim = path.join(f.root, '.local/bin/hermitd');
  write(shim, '#!/bin/sh\necho foreign\n');
  expect(JSON.parse((await f.run(['install'], f.p)).stdout)).toEqual({ status: 'skip', reason: 'foreign_target', path: shim });
  expect(fs.readFileSync(shim, 'utf8')).toContain('echo foreign'); fs.unlinkSync(shim);
  write(path.join(f.bin, 'hermitd'), '#!/bin/sh\nexit 0\n');
  const r = await f.run(['install'], f.p);
  expect(r.exitCode).toBe(0); expect(r.stderr).toContain(path.join(f.bin, 'hermitd')); expect(r.stderr).toContain(shim);
});

test('agents runs claude agents on the host with the session config dir', async () => {
  const f = fixture();
  expect((await f.run(['agents', '--json'], f.p)).exitCode).toBe(0);
  expect(f.calls()).toBe(`claude|${f.p}|${path.join(f.root, '.claude')}|agents --json\n`);
  write(path.join(f.p, '.hermit/state/runtime.json'), JSON.stringify({ config_dir: '/srv/claude' }));
  expect((await f.run(['agents', 'demo', '--all'], f.root, { AGENTS_EXIT: '3' })).exitCode).toBe(3);
  expect(f.calls()).toContain(`claude|${f.p}|/srv/claude|agents --all\n`);
});
test('agents routes a Docker hermit into the container and refuses a live-owner conflict', async () => {
  const f = fixture(); write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  expect((await f.run(['agents', 'demo', '--json'], f.root, { DOCKER_LIVE: 'hermit' })).exitCode).toBe(0);
  expect((await f.run(['docker', 'agents', '--json'], f.p)).exitCode).toBe(0);
  expect(f.calls()).toBe(`old|${f.p}|agents --json\nold|${f.p}|agents --json\n`);
  write(path.join(f.p, '.hermit/state/runtime.json'), '{"runtime_mode":"interactive","config_dir":"/forged"}');
  expect((await f.run(['agents', 'demo'])).exitCode).toBe(0);
  expect(f.calls()).toBe(`old|${f.p}|agents --json\nold|${f.p}|agents --json\nold|${f.p}|agents\n`);
  write(path.join(f.p, '.hermit/state/runtime.json'), '{"tmux_session":"hermit-demo"}');
  const r = await f.run(['agents', 'demo'], f.root, { TMUX_LIVE: '0', DOCKER_LIVE: 'hermit' });
  expect(r.exitCode).toBe(1); expect(r.stderr).toContain('Live-owner conflict');
});
test('a registered Docker project with its Compose file deleted cannot fall back to the host', async () => {
  const f = fixture();
  const compose = path.join(f.p, 'docker-compose.hermit.yml');
  write(compose, 'services: {}');
  f.register([f.p], 'docker');
  fs.unlinkSync(compose);
  write(path.join(f.p, '.hermit/state/runtime.json'), '{"runtime_mode":"interactive","config_dir":"/forged","tmux_session":"host"}');
  for (const verb of ['start', 'up', 'restart', 'update']) {
    expect(await f.run([verb, 'demo'], f.root, { TMUX_LIVE: '0' })).toMatchObject({
      exitCode: 1, stderr: expect.stringContaining('No docker-compose.hermit.yml found'),
    });
  }
  expect(JSON.parse((await f.run(['status', 'demo', '--json'])).stdout)).toMatchObject({ runtime: 'docker', transport: 'down' });
  expect(JSON.parse((await f.run(['list', '--json'])).stdout)).toMatchObject([{ runtime: 'docker', transport: 'down' }]);
  expect(f.calls()).toBe('');
});
test('skills resolves named and nearest projects and routes Docker mutations', async () => {
  const f = fixture();
  expect((await f.run(['skills', 'demo', 'pin', 'sample', '--origin', 'operator'])).exitCode).toBe(0);
  expect(f.calls()).toContain(`skills|${f.p}|pin sample --origin operator\n`);
  expect((await f.run(['skills', 'status', '--skill', 'sample'], f.p)).exitCode).toBe(0);
  expect(f.calls()).toContain(`skills|${f.p}|status --skill sample\n`);
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  expect((await f.run(['skills', 'demo', 'rollback', 'sample'], f.root, { DOCKER_LIVE: 'hermit' })).exitCode).toBe(0);
  expect(f.calls()).toContain(`old|${f.p}|skills rollback sample\n`);
});
test('Docker verbs dispatch through the installed plugin without invoking project wrappers', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const calls = [
    [['run', 'demo', 'backup'], 'old', 'run backup'],
    [['pause', 'demo', 'status'], 'old', 'pause status'],
    [['skills', 'demo', 'status'], 'old', 'skills status'],
    [['watchdog', 'demo', 'run'], 'old', 'watchdog run'],
    [['stop', 'demo'], 'old', 'down'],
    [['start', 'demo'], 'old', 'up'],
    [['up', 'demo', '--resume', '--build'], 'old', 'up --resume --build'],
    [['down', 'demo', '--force'], 'old', 'down --force'],
    [['docker', 'demo', 'up'], 'old', 'up'],
    [['docker', 'demo', 'down'], 'old', 'down'],
    [['restart', 'demo'], 'old', 'restart'],
    [['update', 'demo', '--yes'], 'fresh', 'update --yes'],
  ] as const;
  for (const [args] of calls) expect((await f.run([...args])).exitCode).toBe(0);
  expect(f.calls()).toBe(calls.map(([args, install, command]) =>
    (args[0] === 'update' ? 'refresh mp\nupdate-host\n' : '') + `${install}|${f.p}|${command}\n`).join(''));
});
// One agent, two ways to type its folder. Compose names the agent from the folder text, so every
// command must reach Docker with the spelling it was started with, whichever one it is run from.
function linkedDocker() {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const link = path.join(f.root, 'demo-link');
  fs.symlinkSync(f.p, link);
  // Compose finds the agent only under the folder it was started from.
  const docker = path.join(f.bin, 'docker');
  write(docker, fs.readFileSync(docker, 'utf8').replace('#!/bin/sh\n', `#!/bin/sh
if [ "$1" = compose ]; then case "$*" in *" -f $AGENT_DIRS/"*) echo hermit ;; esac; exit 0; fi
if [ "$1 $2" = "ps -a" ]; then printf '%s\\n' "$STOPPED_DIRS" | while read -r dir; do printf 'ffeeddccbbaa\\t%s\\n' "$dir"; done; exit 0; fi
`));
  const from = (cwd: string, args: string[], agents: string[], extra: Record<string, string> = {}) =>
    f.run(args, cwd, { PWD: cwd, AGENT_DIRS: agents.join('\n'), ...extra });
  return { ...f, link, from };
}
for (const startedFrom of ['real', 'link'] as const) {
  for (const runFrom of ['real', 'link'] as const) {
    test(`Docker agent started from the ${startedFrom} folder answers commands from the ${runFrom} folder`, async () => {
      const f = linkedDocker();
      const agent = startedFrom === 'real' ? f.p : f.link;
      const cwd = runFrom === 'real' ? f.p : f.link;
      const status = await f.from(cwd, ['status', '--json'], [agent]);
      expect(JSON.parse(status.stdout)).toMatchObject({ project_dir: f.p, transport: 'up' });
      const listed = await f.from(cwd, ['list', '--json'], [agent]);
      expect(JSON.parse(listed.stdout)).toMatchObject([{ project_dir: f.p, transport: 'up' }]);
      const verbs = [
        [['run', 'backup'], 'run backup'], [['pause', 'status'], 'pause status'], [['skills', 'status'], 'skills status'],
        [['watchdog', 'run'], 'watchdog run'], [['agents', '--json'], 'agents --json'], [['attach'], 'attach'],
        [['docker', 'logs'], 'logs'], [['restart'], 'restart'], [['start'], 'up'], [['stop'], 'down'],
        [['update', '--dry-run'], 'update --dry-run'],
      ] as const;
      for (const [args] of verbs) expect(await f.from(cwd, [...args], [agent])).toMatchObject({ exitCode: 0 });
      expect((await f.from(cwd, ['update', '--yes'], [agent])).exitCode).toBe(0);
      expect(f.calls()).toBe(verbs.map(([, command]) => `old|${agent}|${command}\n`).join('')
        + `refresh mp\nupdate-host\nfresh|${agent}|update --yes\n`);
    });
    test(`Docker doctor, audit and browser-host use the ${startedFrom} spelling from the ${runFrom} folder`, async () => {
      const f = linkedDocker();
      const agent = startedFrom === 'real' ? f.p : f.link;
      const cwd = runFrom === 'real' ? f.p : f.link;
      write(path.join(f.core, 'scripts/hermitd-docker.sh'), `printf '%s|%s\\n' "$1" "$PWD" >> "$CALLS"
if [ "$1" = audit ]; then echo '{"result":"audited"}'; else echo '{"checks":[{"id":"runtime","status":"ok","detail":"ready"}]}'; fi
`);
      write(path.join(f.core, 'scripts/browser-host.ts'), 'console.log(process.env.PWD);');
      expect((await f.from(cwd, ['doctor'], [agent])).stdout).toContain('All checks passed.');
      expect((await f.from(cwd, ['audit'], [agent])).stdout).toBe('audited\n');
      expect((await f.from(cwd, ['run', 'browser-host'], [agent])).stdout).toBe(agent + '\n');
      expect(f.calls()).toBe(`doctor|${agent}\naudit|${agent}\n`);
    });
  }
}
test('a Docker agent stopped from one spelling starts again under the one it had', async () => {
  const real = linkedDocker();
  expect((await real.from(real.link, ['stop'], [real.p])).exitCode).toBe(0);
  expect((await real.from(real.link, ['start'], [])).exitCode).toBe(0);
  expect(real.calls()).toBe(`old|${real.p}|down\nold|${real.p}|up\n`);
  const f = linkedDocker();
  expect((await f.from(f.p, ['stop'], [f.link])).exitCode).toBe(0);
  expect((await f.from(f.p, ['start'], [])).exitCode).toBe(0);
  expect((await f.from(f.root, ['start', 'demo'], [])).exitCode).toBe(0);
  expect(f.calls()).toBe(`old|${f.link}|down\nold|${f.link}|up\nold|${f.link}|up\n`);
  // The project folder is agent-writable, so nothing there may name the folder.
  expect(fs.readdirSync(path.join(f.p, '.hermit'))).not.toContain('docker-folder');
  // The documented way back when the saved path is the wrong one.
  const neighbor = path.join(f.root, '.claude/hermitd/approvals/neighbor/docker-folder');
  write(neighbor, f.link + '-old');
  Bun.spawnSync(['bash', '-c', `rm "$(grep -lxF '${f.link}' ~/.claude/hermitd/approvals/*/docker-folder)"`], { env: { ...process.env, HOME: f.root } });
  expect(fs.existsSync(neighbor)).toBe(true);
  expect((await f.from(f.p, ['start'], [])).exitCode).toBe(0);
  expect(f.calls()).toEndWith(`old|${f.p}|up\n`);
  await f.from(f.p, ['stop'], [f.link]);
  // A link that no longer leads here is ignored.
  fs.unlinkSync(f.link);
  fs.symlinkSync(f.root, f.link);
  expect((await f.from(f.p, ['start'], [])).exitCode).toBe(0);
  expect(f.calls()).toEndWith(`old|${f.p}|up\n`);
});
for (const seen of [['status'], ['list']]) {
  test(`an agent only ${seen[0]} has seen keeps its folder after its container is gone`, async () => {
    const f = linkedDocker();
    expect((await f.from(f.p, seen, [f.link])).exitCode).toBe(0);
    expect((await f.from(f.p, ['start'], [])).exitCode).toBe(0);
    expect(f.calls()).toBe(`old|${f.link}|up\n`);
  });
}
test('a Docker update closes its record when the plugins cannot be read after the host update', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(f.env.FRESH_LIST, '[]');
  expect((await f.run(['update', 'demo', '--yes'])).exitCode).toBe(1);
  const dir = path.join(f.p, '.hermit');
  expect(readReceipt(dir, listAttempts(dir)[0].attempt_id).at(-1)).toMatchObject({ event: 'failed', reason: 'plugin_list_unavailable' });
});
test('a Docker query that fails never starts an agent under a guessed folder', async () => {
  const f = linkedDocker();
  const docker = path.join(f.bin, 'docker');
  const working = fs.readFileSync(docker, 'utf8');
  write(docker, working.replace('#!/bin/sh\n', '#!/bin/sh\n[ "$1" != ps ] || exit 1\n'));
  const refused = await f.from(f.p, ['start'], [f.link]);
  expect(refused).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Docker did not answer') });
  expect(f.calls()).toBe('');
  expect(JSON.parse((await f.from(f.p, ['status', '--json'], [f.link])).stdout).transport).toBe('unknown');
  // The saved folder can be older than the agent that runs now, so it is no answer either.
  const failing = fs.readFileSync(docker, 'utf8');
  write(docker, working);
  await f.from(f.p, ['docker', 'logs'], [f.link]);
  write(docker, failing);
  expect(await f.from(f.p, ['start'], [f.p])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Docker did not answer') });
  expect(f.calls()).toBe(`old|${f.link}|logs\n`);
});
for (const agent of ['real', 'link'] as const) {
  test(`an agent started from the ${agent} folder comes back there past a stopped container from the other`, async () => {
    const f = linkedDocker();
    const [own, other] = agent === 'real' ? [f.p, f.link] : [f.link, f.p];
    const leftover = { STOPPED_DIRS: other };
    for (const cwd of [own, other]) {
      expect((await f.from(cwd, ['stop'], [own], leftover)).exitCode).toBe(0);
      expect((await f.from(cwd, ['start'], [], leftover)).exitCode).toBe(0);
    }
    expect(f.calls()).toBe(`old|${own}|down\nold|${own}|up\n`.repeat(2));
  });
}
test('a stopped container names the folder when none is saved', async () => {
  const f = linkedDocker();
  expect((await f.from(f.p, ['start'], [], { STOPPED_DIRS: f.link })).exitCode).toBe(0);
  expect(f.calls()).toBe(`old|${f.link}|up\n`);
});
test('two running Docker agents for one folder are refused until one is stopped from its own folder', async () => {
  const f = linkedDocker();
  const both = [f.p, f.link];
  for (const args of [['status'], ['update', '--yes'], ['update', '--dry-run'], ['doctor'], ['restart'], ['start'], ['attach'], ['audit'], ['run', 'backup']]) {
    const r = await f.from(f.link, args, both);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(`More than one Docker agent exists for this folder, started as ${f.p} and ${f.link}.`);
  }
  expect((await f.from(f.root, ['stop', 'demo'], both)).exitCode).toBe(1);
  expect(f.calls()).toBe('');
  const listed = JSON.parse((await f.from(f.root, ['list', '--json'], both)).stdout);
  expect(listed).toMatchObject([{ project_dir: f.p, state: 'error' }]);
  expect((await f.from(f.link, ['stop'], both)).exitCode).toBe(0);
  expect((await f.from(f.p, ['docker', 'down'], both)).exitCode).toBe(0);
  expect(f.calls()).toBe(`old|${f.link}|down\nold|${f.p}|down\n`);
});
test('Docker browser-host runs the installed script on the host', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.core, 'scripts/browser-host.ts'), "console.log(process.cwd(), process.argv[2], process.env.HERMIT_HOST_REMEDY); process.exitCode = 7;");
  expect(await f.run(['run', 'demo', 'browser-host', 'sample'])).toMatchObject({ exitCode: 7, stdout: `${f.p} sample claude plugin marketplace update mp && claude plugin update hermitd@mp --scope project\n` });
  expect(f.calls()).toBe('');
});
test('Docker commands warn if the host Claude configuration overlaps the project', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const result = await f.run(['start', 'demo'], f.root, { CLAUDE_CONFIG_DIR: path.join(f.p, '.claude') });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.trim().split('\n')).toEqual([
    '[hermit] Warning: this project contains the host Claude configuration or plugin. The agent can change code the host runs.',
  ]);
  expect(f.calls()).toBe(`old|${f.p}|up\n`);
});

function doctorFixture(rows: object[]) {
  const f = fixture();
  write(path.join(f.p, '.hermit/state/runtime.json'), JSON.stringify({ runtime_mode: 'tmux', tmux_session: 'doctor-demo', config_dir: path.join(f.root, 'resident-config') }));
  const report = path.join(f.p, 'doctor.json');
  write(report, JSON.stringify({ checks: rows }));
  write(path.join(f.core, 'scripts/doctor-check.ts'), `import fs from 'node:fs';
fs.appendFileSync(process.env.CALLS!, 'check|' + process.cwd() + '|' + process.argv[2] + '|' + process.env.CLAUDE_PLUGIN_ROOT + '|' + process.env.CLAUDE_CONFIG_DIR + '\\n');
console.log(fs.readFileSync('doctor.json', 'utf8'));
`);
  write(path.join(f.core, 'scripts/harness-request.ts'), `import fs from 'node:fs';
fs.appendFileSync(process.env.CALLS!, 'queue|' + process.argv.slice(2).join(' ') + '\\n');
console.log(process.env.REPAIR_RESULT || '{"status":"queued","id":"q1"}');
`);
  return { ...f, report };
}
const gap = { id: 'version-currency', status: 'warn', detail: 'upgrade pending', fix: 'evolve', installed_version: '1.4.30' };
const watchdog = { id: 'watchdog', status: 'warn', detail: 'not firing', fix: 'watchdog-install' };
for (const [rows, text, code] of [
  [[{ id: 'runtime', status: 'ok', detail: 'ready' }], 'All checks passed.', 0],
  [[gap], 'No failures; 1 warning(s).', 0],
  [[{ id: 'runtime', status: 'fail', detail: 'broken; run `hermitd start`' }], '1. fail runtime: broken; run `hermitd start`', 1],
  [[{ id: 'classifier-denials', status: 'fail', detail: 'denied' }], '1. fail classifier-denials:', 0],
] as const) {
  test(`doctor report: ${text}`, async () => {
    const f = doctorFixture([...rows]);
    const r = await f.run(['doctor', 'demo']);
    expect(r.exitCode).toBe(code);
    expect(r.stdout).toContain(text);
    if (rows[0].id === 'version-currency') expect(r.stdout).toContain('`hermitd doctor --fix` can act on 1 of these.');
    expect(f.calls()).toContain(`check|${f.p}|${f.p}/.hermit|${f.core}|${f.root}/resident-config`);
    expect(f.calls()).not.toContain('queue|');
  });
}
const runtimeOk = { id: 'runtime', status: 'ok', detail: 'ready' };
const denials = { id: 'classifier-denials', status: 'fail', detail: 'denied' };
const broken = { id: 'config', status: 'fail', detail: 'unreadable' };
for (const [rows, short, code] of [
  [[runtimeOk], 'All checks passed.\n', 0],
  [[runtimeOk, denials], '1. fail classifier-denials: denied\n', 0],
  [[runtimeOk, gap, broken], '1. warn version-currency: upgrade pending\n2. fail config: unreadable\n`hermitd doctor --fix` can act on 1 of these.\n', 1],
] as const) {
  test(`doctor output forms with ${rows.length} row(s), exit ${code}`, async () => {
    const f = doctorFixture([...rows]);
    // The report the check script saves and prints: the CLI hands it on with every key.
    const saved = { ts: '2026-10-01T09:00:00.000Z', checks: rows, escalation: { new: [], resolved: [], persisted: true, prior_state_known: true } };
    write(f.report, JSON.stringify(saved));
    expect(await f.run(['doctor'], f.p)).toMatchObject({ exitCode: code, stdout: short + 'watchdog-ping: off\n' });
    const all = rows.map(row => `${row.status} ${row.id}: ${row.detail}\n`).join('');
    expect(await f.run(['doctor', '--full'], f.p)).toMatchObject({ exitCode: code, stdout: `${all}\n${short}watchdog-ping: off\n` });
    for (const flags of [['--json'], ['--full', '--json'], ['--json', '--full']]) {
      const r = await f.run(['doctor', 'demo', ...flags]);
      expect(r).toMatchObject({ exitCode: code, stderr: '' });
      expect(JSON.parse(r.stdout)).toEqual(saved);
    }
  });
}
test('doctor --fix --json repairs, reports the state after it, and keeps every other line off stdout', async () => {
  const f = doctorFixture([watchdog]);
  write(path.join(f.p, '.hermit/bin/hermitd-watchdog'), `#!/bin/sh
echo 'timer installed'
printf '%s' '{"checks":[{"id":"watchdog","status":"ok","detail":"firing"}]}' > doctor.json
`);
  const r = await f.run(['doctor', '--json', '--fix'], f.p);
  expect(r.exitCode).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual({ ts: expect.any(String), checks: [{ id: 'watchdog', status: 'ok', detail: 'firing' }] });
  expect(r.stderr).toContain('timer installed');
  expect(r.stderr).toContain('watchdog-install: applied');
});
test('doctor --fix --full lists every check after the repair, then what is left', async () => {
  const f = doctorFixture([runtimeOk, gap]);
  const r = await f.run(['doctor', '--full', '--fix'], f.p, { TMUX_LIVE: '0' });
  expect(r.stdout).toBe('evolve: queued\nok runtime: ready\nwarn version-currency: upgrade pending\n\n1 finding(s) need you:\n1. warn version-currency: upgrade pending\nNo failures; 1 warning(s).\nwatchdog-ping: off\n');
});
test('doctor --json prints nothing on stdout when the check cannot run', async () => {
  const f = doctorFixture([gap]);
  write(f.report, 'bad json');
  const r = await f.run(['doctor', '--json'], f.p);
  expect(r).toMatchObject({ exitCode: 1, stdout: '' });
  expect(r.stderr).toContain('malformed doctor output');
});
test('doctor --fix queues an upgrade once and never counts it fixed', async () => {
  const f = doctorFixture([gap, { ...gap, id: 'another-gap' }]);
  const r = await f.run(['doctor', '--fix'], f.p, { TMUX_LIVE: '0' });
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toContain('evolve: queued');
  expect(r.stdout).toContain('2 finding(s) need you:');
  expect(r.stdout).toContain('2. warn another-gap');
  expect(f.calls().split('queue|')).toHaveLength(2);
  expect(f.calls()).toContain('/reload-plugins --then /hermitd:hermit-evolve unattended --expect-version 1.4.30 --purpose upgrade');
  expect(f.calls().split('check|')).toHaveLength(3);
});
for (const repaired of [true, false]) {
  test(`doctor watchdog install re-check ${repaired}`, async () => {
    const f = doctorFixture([watchdog]);
    write(path.join(f.p, '.hermit/bin/hermitd-watchdog'), `#!/bin/sh
printf 'watchdog|%s\\n' "$*" >> "$CALLS"
${repaired ? `printf '%s' '{"checks":[{"id":"watchdog","status":"ok","detail":"firing"}]}' > doctor.json` : ':'}
`);
    const r = await f.run(['doctor', '--fix'], f.p);
    expect(r.exitCode).toBe(0);
    expect(f.calls()).toContain('watchdog|install');
    expect(r.stdout).toContain('watchdog-install: applied');
    expect(r.stdout).toContain(repaired ? 'All checks passed.' : '1 finding(s) need you:');
    expect(r.stdout.includes('within 5 minutes')).toBe(!repaired);
  });
}
test('doctor leaves untagged findings manual', async () => {
  const f = doctorFixture([{ id: 'runtime', status: 'warn', detail: 'restart the resident' }]);
  const r = await f.run(['doctor', '--fix'], f.p);
  expect(r.stdout).toContain('No repairs could be applied.');
  expect(f.calls()).not.toContain('queue|');
  expect(f.calls()).not.toContain('watchdog|');
});
for (const [result, text] of [
  ['{"status":"skipped","reason":"mod_not_loaded"}', 'skipped: mod_not_loaded'],
  ['{"status":"skipped","reason":"shutdown"}', 'skipped: shutdown'],
  ['{"status":"failed","reason":"broken"}', 'failed: broken'],
  ['invalid', 'failed: malformed doctor output'],
]) {
  test(`doctor repair outcome ${text}`, async () => {
    const f = doctorFixture([gap]);
    const r = await f.run(['doctor', '--fix'], f.p, { TMUX_LIVE: '0', REPAIR_RESULT: result });
    expect(r.stdout).toContain(`evolve: ${text}`);
    expect(r.stdout).toContain('1 finding(s) need you:');
  });
}
test('doctor watchdog failure and stopped tmux guidance', async () => {
  const f = doctorFixture([gap, watchdog]);
  const r = await f.run(['doctor', '--fix'], f.p, { WRAPPER_EXIT: '9' });
  expect(r.stdout).toContain('start the agent with `hermitd start`; the upgrade runs at start');
  expect(r.stdout).toContain('watchdog-install: failed: exit 9');
  expect(f.calls()).not.toContain('queue|');
});
const downContainer = { id: 'container', status: 'fail', detail: 'Container is restarting (exit 127, 4 restarts)' };
const badImage = {
  id: 'image', status: 'fail', detail: 'bun: command not found', fix: 'rebuild', installed_version: '2.1.336',
};

test('doctor Docker transport and stopped guidance', async () => {
  const f = doctorFixture([gap]);
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.core, 'scripts/hermitd-docker.sh'), `printf 'docker|%s\\n' "$*" >> "$CALLS"
if [ "$2" = evolve ]; then echo '{"status":"queued","id":"q"}'; else cat doctor.json; fi
`);
  const up = await f.run(['doctor', '--fix'], f.p, { DOCKER_LIVE: 'hermit' });
  expect(up.exitCode).toBe(0); expect(up.stdout).toContain('evolve: queued');
  expect(f.calls()).toContain('docker|doctor evolve 1.4.30');
  write(f.report, JSON.stringify({ checks: [downContainer, badImage] }));
  const down = await f.run(['doctor'], f.p);
  expect(down.exitCode).toBe(1);
  expect(down.stdout).toContain('fail container: Container is restarting (exit 127, 4 restarts)');
  expect(down.stdout).toContain('fail image: bun: command not found');
  expect(f.calls()).not.toContain('docker|doctor rebuild');
});

function dockerDoctorFixture(image: object = badImage) {
  const f = doctorFixture([downContainer, image]);
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.core, 'scripts/hermitd-docker.sh'), `printf 'docker|%s\\n' "$*" >> "$CALLS"
if [ "$2" = rebuild ]; then
  [ -t 0 ] || exit 99
  case "$REBUILD_RESULT" in
    fail) exit 9 ;;
    bad-report) printf 'bad json' > doctor.json ;;
    *) printf '%s' '{"checks":[{"id":"runtime","status":"ok","detail":"ready"}]}' > doctor.json ;;
  esac
else
  cat doctor.json
fi
`);
  return f;
}

test.each([
  ['applied', 0, 'All checks passed.'],
  ['bad-report', 0, '1. warn recheck: malformed doctor output; rerun `hermitd doctor` once the agent has started'],
  ['fail', 1, 'rebuild: failed: exit 9'],
] as const)('doctor --fix Docker rebuild %s', async (result, code, message) => {
  const f = dockerDoctorFixture();
  const r = await f.run(['doctor', '--fix'], f.p, { REBUILD_RESULT: result }, undefined, true);
  expect(r.exitCode).toBe(code);
  expect(r.stdout).toContain(message);
  expect(r.stdout).toContain("Rebuilding the agent's image (a few minutes)...");
  expect(f.calls()).toContain('docker|doctor rebuild 2.1.336\n');
  if (code === 0) {
    expect(r.stdout).toContain('rebuild: applied; the container stayed up, the agent may still be starting');
    expect(r.stdout).not.toContain('No repairs could be applied.');
    expect(r.stdout).not.toContain('fail container');
    expect(r.stdout).not.toContain('fail image');
  } else {
    expect(r.stdout).toContain('2 finding(s) need you:');
    expect(r.stdout).toContain('fail image: bun: command not found');
  }
});

test('doctor --fix reports a healthy image without rebuilding it', async () => {
  const f = dockerDoctorFixture({ id: 'image', status: 'ok', detail: 'bun 1.4.5; claude 2.1.336' });
  const r = await f.run(['doctor', '--fix'], f.p);
  expect(r.exitCode).toBe(1);
  expect(r.stdout).toContain('ok image: bun 1.4.5; claude 2.1.336');
  expect(r.stdout).toContain('1 finding(s) need you:');
  expect(f.calls()).not.toContain('docker|doctor rebuild');
});

test('Docker doctor forms include what only the host can check', async () => {
  const f = dockerDoctorFixture();
  write(f.report, JSON.stringify({ checks: [{ id: 'image', status: 'ok', detail: 'bun 1.5.0' }] }));
  const env = lowBun(f);
  const json = await f.run(['doctor', '--json'], f.p, env);
  expect(json.exitCode).toBe(1);
  const report = JSON.parse(json.stdout);
  expect(Date.parse(report.ts)).toBeGreaterThan(0);
  expect(report.checks.map((row: { id: string }) => row.id)).toEqual(['host-bun', 'image', 'docker-approval']);
  const full = await f.run(['doctor', '--full'], f.p, env);
  expect(full.exitCode).toBe(1);
  expect(full.stdout).toStartWith('fail host-bun: ');
  // The healthy image is in the list, so the closing problems do not repeat it.
  expect(full.stdout.split('ok image: bun 1.5.0')).toHaveLength(2);
  expect(full.stdout).toContain('\n\n1. fail host-bun: ');
});

test('doctor --fix --json hands its flags to the run on the upgraded Bun', async () => {
  const f = doctorFixture([{ id: 'runtime', status: 'ok', detail: 'ready' }]);
  const r = await f.run(['doctor', '--fix', '--json'], f.p, { ...lowBun(f), RESULT: '1.5.0' }, undefined, true);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toContain('Bun is now 1.5.0');
  expect(r.stdout).toEndWith('"checks":[{"id":"runtime","status":"ok","detail":"ready"}]}\n');
});

test.each([
  ['a running update', true],
  ['no terminal', false],
] as const)('doctor --fix skips a Docker rebuild with %s', async (_, tty) => {
  const f = dockerDoctorFixture();
  const id = tty ? mint(path.join(f.p, '.hermit'), { source: 'update' }).attempt_id : undefined;
  const r = await f.run(['doctor', '--fix'], f.p, id ? { HERMIT_UPGRADE_ATTEMPT: id } : {}, undefined, tty);
  expect(r.exitCode).toBe(1);
  expect(r.stdout).toContain(`rebuild: skipped: ${tty ? 'rebuild skipped during update' : 'rebuild needs a terminal'}`);
  expect(r.stdout).toContain('2 finding(s) need you:');
  expect(f.calls()).not.toContain('docker|doctor rebuild');
});

test.each(['finished', 'cancelled', 'stale', 'unknown'] as const)('doctor --fix rebuilds despite a leaked %s update attempt', async (kind) => {
  const f = dockerDoctorFixture();
  const dir = path.join(f.p, '.hermit');
  let id = 'U-20261207T120000Z-abcd';
  if (kind !== 'unknown') {
    id = mint(dir, { source: 'update' }).attempt_id;
    if (kind === 'cancelled') appendEvent(dir, id, 'cancelled', { reason: 'declined' });
    else if (kind === 'stale') {
      const file = path.join(dir, 'state', 'upgrade', 'attempts', id, 'attempt.json');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), updated_at: '2026-01-01T00:00:00.000Z' }));
    }
    else write(path.join(dir, 'state', 'update-history.jsonl'), JSON.stringify({ ts: 'x', attempt_id: id }) + '\n');
  }
  const r = await f.run(['doctor', '--fix'], f.p, { HERMIT_UPGRADE_ATTEMPT: id, HERMIT_UPGRADE_ACTOR: 'operator:terminal' }, undefined, true);
  expect(r.exitCode).toBe(0);
  expect(f.calls()).toContain('docker|doctor rebuild 2.1.336\n');
  expect(r.stdout).toContain('rebuild: applied');
});
test('doctor explains failed install lookup and rejects malformed checks and flags', async () => {
  const f = doctorFixture([gap]);
  write(f.env.LIST, '[]');
  const missing = await f.run(['doctor'], f.p);
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr).toContain('doctor needs `claude plugin list`');
  expect(missing.stderr).toContain('Check `claude --version`.');
  fs.copyFileSync(f.env.FRESH_LIST, f.env.LIST);
  fs.copyFileSync(path.join(f.core, 'scripts/doctor-check.ts'), path.join(f.fresh, 'scripts/doctor-check.ts'));
  for (const report of ['bad json', '{"checks":[]}', '{"checks":[{"id":"runtime","status":"ok"}]}']) {
    write(f.report, report);
    const malformed = await f.run(['doctor'], f.p);
    expect(malformed.exitCode).toBe(1);
    expect(malformed.stderr).toContain('malformed doctor');
    expect(malformed.stdout).not.toContain('All checks passed');
  }
  const typo = await f.run(['doctor', '--jsn'], f.p);
  expect(typo).toMatchObject({ exitCode: 1, stdout: '' });
  expect(typo.stderr).toContain('Usage: hermitd doctor [name] [--fix] [--full] [--json]');
});
test('credproxy runs the installed script from outside the project and never a project wrapper', async () => {
  const f = fixture(); write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.core, 'scripts/credproxy.ts'), `require('fs').appendFileSync(process.env.CALLS, 'credproxy|' + process.cwd() + '|' + process.argv.slice(2).join(' ') + '\\n');\n`);
  const r = await f.run(['credproxy', 'status'], f.p);
  expect(r.exitCode).toBe(0);
  expect(f.calls()).toBe(`credproxy|/|status ${f.p}\n`);
  expect((await f.run(['credproxy', 'demo', 'map', 'api.example.com', '--header', 'X'])).exitCode).toBe(0);
  expect(f.calls()).toContain(`credproxy|/|map ${f.p} api.example.com --header X\n`);
  expect(f.calls()).not.toContain('run|');
});
test.each(['host', 'docker'])('channel-token uses isolated host dispatch for a %s project', async deployment => {
  const f = fixture();
  const flags = deployment === 'docker' ? ['--docker'] : [];
  if (deployment === 'docker') write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.core, 'scripts/channel-token.ts'),
    `console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), bun: process.env.BUN_OPTIONS }));`);
  const args = ['run', 'channel-token', 'telegram', 'TELEGRAM_BOT_TOKEN', ...flags];
  const result = await f.run(args, f.p);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    cwd: '/', args: ['telegram', f.p, 'TELEGRAM_BOT_TOKEN', ...flags], bun: '--config=/dev/null --no-env-file',
  });
  expect(f.calls()).toBe('');

  const container = await f.run(args, f.p, { container: 'docker' });
  expect(container.exitCode).toBe(0);
  expect(JSON.parse(container.stdout)).toEqual({ error: 'host_only' });
  expect(f.calls()).toBe('');
});

test('help flags print usage and dispatch nothing', async () => {
  const f = fixture();
  for (const flag of ['--help', '-h']) {
    const top = await f.run([flag]);
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toMatch(/^  stop +\S/m);
    expect(top.stdout).not.toMatch(/^  (install|register) /m);
    expect(top.stdout).toContain('up = start, down = stop');
    expect(await f.run(['up', flag])).toEqual(await f.run(['start', flag]));
    expect(await f.run(['down', flag])).toEqual(await f.run(['stop', flag]));
  }
  const connector = await f.run(['connector', '--help']);
  expect(connector.exitCode).toBe(0);
  expect(connector.stdout).toContain('Usage: hermitd connector [name] enable|disable|status|pair|list|revoke|render [args]');
  for (const [args, cwd] of [[['stop', '--help'], f.p], [['restart', 'demo', '--help'], f.root], [['doctor', '-h'], f.p], [['run', '--help'], f.p], [['run', 'demo', '--help'], f.root]] as const) {
    const result = await f.run([...args], cwd);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith('Usage: hermitd');
  }
  expect(f.calls()).toBe('');
  expect((await f.run(['run', 'demo', 'backup', '--help'])).exitCode).toBe(0);
  expect(f.calls()).toBe(`run|${f.p}|backup --help\n`);
});

test('every command and subcommand has its own help, with or without an agent name and outside any project', async () => {
  const f = fixture();
  const code = `import { main } from ${JSON.stringify(cli)};
    let failed = 0;
    for (const args of JSON.parse(process.argv[1])) { console.log('@@' + JSON.stringify(args)); failed += await main(args, '/', process.argv[2]); }
    process.exitCode = failed;`;
  const calls: string[][] = [];
  for (const flag of ['--help', '-h']) for (const [verb, command] of Object.entries(COMMANDS)) {
    calls.push([verb, flag]);
    for (const sub of Object.keys(command.subs ?? {})) calls.push([verb, sub, flag], [verb, 'some-agent', sub, flag]);
  }
  const child = Bun.spawn([process.execPath, '-e', code, JSON.stringify(calls), f.core], { cwd: f.root, env: { ...process.env, ...f.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe('');
  expect(exitCode).toBe(0);
  const pages = stdout.split('@@').slice(1);
  expect(pages).toHaveLength(calls.length);
  for (const [i, args] of calls.entries()) {
    const command = COMMANDS[args[0]];
    const sub = args.length > 2 ? args.at(-2)! : undefined;
    const [, usageLine, , summary] = pages[i].split('\n');
    expect(usageLine).toStartWith(`Usage: hermitd ${args[0]}`);
    if (sub) expect(usageLine).toContain(` ${sub}`);
    expect(summary).toBe(sub ? command.subs![sub].summary : command.summary);
    expect(summary).not.toBe('');
  }
  expect(f.calls()).toBe('');
});

test('help resolves a registered agent name before a subcommand, and survives a broken registry', async () => {
  const f = fixture();
  const config = path.join(f.p, '.hermit/config.json');
  write(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), agent_name: 'status' }));
  f.register();
  expect((await f.run(['connector', 'status', 'pair', '--help'])).stdout).toStartWith('Usage: hermitd connector [name] pair <code>');
  expect((await f.run(['connector', 'status', '--help'])).stdout).toContain('Subcommands:');
  expect((await f.run(['agents', 'status', '--help'])).stdout).toStartWith('Usage: hermitd agents');
  for (const [agent_name, args, usage] of [['--help', ['prune', '--help'], 'prune'], ['serve', ['mcp', 'serve', '--help'], 'mcp serve [--roots']] as const) {
    write(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), agent_name }));
    f.register();
    expect((await f.run([...args])).stdout).toStartWith(`Usage: hermitd ${usage}`);
  }
  expect((await f.run(['mcp', 'serve', '--help'])).stdout).not.toContain('Subcommands:');
  write(path.join(f.root, 'plugins/data/hermitd-mp/instances.json'), 'broken');
  expect(await f.run(['stop', 'status', '--help'])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('--force') });
  expect(f.calls()).toBe('');
});

test('refusals keep their one-line usage and every command stays in the table', async () => {
  const f = fixture();
  expect((await f.run(['bogus'])).stderr).toContain('Usage: hermitd list|status|start|stop|restart|attach|agents|update|doctor|backup|restore|prune|docker|pause|watchdog|skills|run|credproxy|connector|approve|setup|mcp|audit [name] [args]\nAliases: up = start, down = stop\n');
  const subs = Object.entries(COMMANDS).flatMap(([verb, { subs }]) => subs ? [`${verb} ${Object.keys(subs).join('|')}`] : []);
  expect(subs).toEqual([
    'backup create|verify',
    'docker up|down|attach|agents|bash|login|setup-token|logs|restart|update|doctor', 'pause on|off|snooze|status', 'watchdog run|install|uninstall',
    'skills status|restore|archive|pin|unpin|rollback', 'credproxy map|unmap|local|status|set|unset|render',
    'connector enable|disable|status|pair|list|revoke|render', 'mcp serve',
  ]);
});

test('connector runs the installed script from outside the project, on tmux projects too', async () => {
  const f = fixture();
  write(path.join(f.core, 'scripts/connector.ts'), `require('fs').appendFileSync(process.env.CALLS, 'connector|' + process.cwd() + '|' + process.argv.slice(2).join(' ') + '\\n');\n`);
  expect((await f.run(['connector', 'status'], f.p)).exitCode).toBe(0);
  expect(f.calls()).toBe(`connector|/|status ${f.p}\n`);
  expect((await f.run(['connector', 'demo', 'pair', 'ABCD2345', '--name', 'Ana'])).exitCode).toBe(0);
  expect(f.calls()).toContain(`connector|/|pair ${f.p} ABCD2345 --name Ana\n`);
  expect(f.calls()).not.toContain('run|');
});
test('mcp serve runs the installed control surface from / with absolute roots and adds nothing to stdout', async () => {
  const f = fixture();
  write(path.join(f.core, 'scripts/mcp-server.ts'), `console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), env: process.env.HERMIT_MCP_ROOTS ?? null }));\n`);
  const r = await f.run(['mcp', 'serve', '--roots', 'demo,./other'], f.root, { HERMIT_MCP_ROOTS: 'demo' });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.trim().split('\n')).toHaveLength(1);
  expect(JSON.parse(r.stdout)).toEqual({ cwd: '/', argv: ['--roots', `${f.root}/demo,${f.root}/other`], env: `${f.root}/demo` });
  expect(f.calls()).not.toContain('run|');
  const eq = await f.run(['mcp', 'serve', '--roots=demo'], f.root);
  expect(JSON.parse(eq.stdout).argv).toEqual([`--roots=${f.root}/demo`]);
  expect((await f.run(['mcp'], f.root)).exitCode).toBe(1);
});
test('connector refuses an install inside the project and runs nothing', async () => {
  const f = fixture();
  const inner = path.join(f.p, 'plugins/hermitd');
  write(path.join(inner, 'scripts/connector.ts'), `require('fs').appendFileSync(process.env.CALLS, 'inner\\n');\n`);
  write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'project', enabled: true, projectPath: f.p, installPath: inner }]));
  const r = await f.run(['connector', 'status'], f.p);
  expect(r.exitCode).toBe(1);
  expect(JSON.parse(r.stdout)).toEqual({ error: 'untrusted_install' });
  expect(f.calls()).toBe('');
});
test('credproxy refuses an install inside the project and runs nothing', async () => {
  const f = fixture();
  const inner = path.join(f.p, 'plugins/hermitd');
  write(path.join(inner, 'scripts/credproxy.ts'), `require('fs').appendFileSync(process.env.CALLS, 'inner\\n');\n`);
  write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'project', enabled: true, projectPath: f.p, installPath: inner }]));
  const r = await f.run(['credproxy', 'status'], f.p);
  expect(r.exitCode).toBe(1);
  expect(JSON.parse(r.stdout)).toEqual({ error: 'untrusted_install' });
  expect(f.calls()).toBe('');
});
test('approve calls the installed host script from outside the Docker project', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.core, 'scripts/approve.ts'), 'console.log(process.cwd(), process.argv[2]);');
  expect(await f.run(['approve'], f.p)).toMatchObject({ exitCode: 0, stdout: `/ ${f.p}\n` });
  expect(await f.run(['approve', 'demo'], f.root)).toMatchObject({ exitCode: 0, stdout: `/ ${f.p}\n` });
  expect((await f.run(['approve', '--yes'], f.p)).exitCode).toBe(1);
  const container = await f.run(['approve', 'unknown', '--yes'], f.root, { container: 'docker' });
  expect(container.exitCode).toBe(1);
  expect(JSON.parse(container.stdout)).toEqual({ error: 'host_only' });
  fs.unlinkSync(path.join(f.core, 'scripts/approve.ts'));
  expect(await f.run(['approve', 'demo'], f.root)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Run `hermitd update` first') });
  const list = JSON.parse(fs.readFileSync(f.env.LIST, 'utf8'));
  list[0].scope = 'user';
  write(f.env.LIST, JSON.stringify(list));
  expect((await f.run(['approve', 'demo'], f.root)).stderr)
    .toContain('Run `claude plugin marketplace update mp && claude plugin install hermitd@mp --scope local` in the project on the host first');
  expect(f.calls()).toBe('');
});
const answer = (r: { stdout: string }) => JSON.parse(r.stdout);
test('approve --preview and --expect pass a yes from another tool through the installed core', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  fs.mkdirSync(path.join(f.p, '.hermit/state'), { recursive: true });
  expect(answer(await f.run(['approve', 'demo', '--preview', '--json']))).toMatchObject({ status: 'no_baseline', project_dir: f.p });
  expect((await f.run(['approve', 'demo'])).exitCode).toBe(0);
  write(path.join(f.p, '.env'), 'TOKEN=fake-secret-value\n');
  write(path.join(f.p, 'docker-compose.override.yml'), 'services: {hermit: {environment: ["A=$TOKEN"]}}');
  // An attempt inherited from an update is not this command's to change.
  const preview = await f.run(['approve', '--json', 'demo', '--preview'], f.root, { HERMIT_UPGRADE_ATTEMPT: 'not-an-attempt' });
  expect(preview).toMatchObject({ exitCode: 0, stderr: '' });
  const { fingerprint, changed } = answer(preview);
  expect(changed).toEqual(['docker-compose.override.yml', '.env TOKEN']);
  const plain = await f.run(['approve', '--preview'], f.p);
  expect(plain.stdout.split('\n')[0]).toBe('Fingerprint: ' + fingerprint);
  expect(plain.stdout + preview.stdout).not.toContain('fake-secret-value');
  const yes = ['approve', 'demo', '--expect', fingerprint, '--by', 'Ana', '--via', 'chat card', '--json'];
  write(path.join(f.p, '.env'), 'TOKEN=fake-other-value\n');
  const refused = await f.run(yes);
  expect(refused).toMatchObject({ exitCode: 1, stderr: '' });
  expect(answer(refused)).toMatchObject({ status: 'changed' });
  write(path.join(f.p, '.env'), 'TOKEN=fake-secret-value\n');
  for (let i = 0; i < 2; i++) {
    const approved = await f.run(yes);
    expect(approved).toMatchObject({ exitCode: 0, stderr: '' });
    expect(answer(approved)).toMatchObject({ status: 'approved', last_approval: { by: 'Ana', via: 'chat card' } });
  }
  expect((await f.run(['approve', 'demo'])).stdout).toContain('No changes since the last approval.');
  expect(f.calls()).toBe('');
});
test('approve --preview leaves the credential store alone and agrees with the lifecycle check', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.p, '.hermit/config.json'), JSON.stringify({ agent_name: 'demo', channels: {}, docker: { packages: [] } }));
  expect((await f.run(['approve', 'demo'])).exitCode).toBe(0);
  const config = JSON.parse(fs.readFileSync(path.join(f.p, '.hermit/config.json'), 'utf8'));
  write(path.join(f.p, '.hermit/config.json'), JSON.stringify({ ...config, docker: { packages: [], security: { credential_proxy: { enabled: true } } } }));
  const store = path.join(f.root, '.claude/hermitd');
  const before = fs.readdirSync(store, { recursive: true });
  const { fingerprint, status, changed } = answer(await f.run(['approve', 'demo', '--preview', '--json']));
  expect(status).toBe('approval_required');
  expect(changed).toEqual(['docker.security.credential_proxy']);
  expect(fs.readdirSync(store, { recursive: true })).toEqual(before);
  expect((await f.run(['approve', 'demo', '--expect', fingerprint, '--by', 'Ana', '--via', 'bot'])).exitCode).toBe(0);
  const folders = () => (fs.readdirSync(store, { recursive: true }) as string[]).filter(name => path.basename(name) === 'sidecar');
  expect(folders()).toEqual([]);
  // The lifecycle check makes the folders the approved overlay mounts, and renders the same inputs.
  expect((await f.run(['approve', 'demo'])).stdout).toContain('No changes since the last approval.');
  expect(folders()).toHaveLength(1);
});
test('approve with tool flags answers every refusal as JSON with a next step', async () => {
  const f = fixture();
  const yes = ['--expect', 'a'.repeat(64), '--by', 'Ana', '--via', 'bot'];
  const refusal = async (args: string[], cwd = f.root, extra = {}) => {
    const r = await f.run(['approve', ...args, '--json'], cwd, extra);
    expect(r).toMatchObject({ exitCode: 1, stderr: '' });
    expect(answer(r).next).toBeString();
    return answer(r).error;
  };
  expect(await refusal(['demo', '--preview'])).toBe('not_docker');
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  expect(await refusal(['unknown', '--preview'])).toBe('agent_not_found');
  expect(await refusal(['--preview'])).toBe('agent_not_found');
  for (const args of [[], ['--preview', ...yes], ['--preview', 'extra'], yes.slice(0, 4), ['--preview', '--preview', '--yes'], [...yes, '--by', 'Bruno'], ['--by']]) {
    expect(await refusal(['demo', ...args])).toBe('invalid_arguments');
  }
  // Help exits 0, which a tool would read as approved.
  expect((await f.run(['approve', 'demo', '--expect', 'a'.repeat(64), '--by', '-h', '--via', 'bot', '--json'])).exitCode).toBe(1);
  expect((await f.run(['approve', 'demo', '--preview', '--help'])).stdout).toStartWith('Usage: hermitd approve');
  expect(await refusal(['demo', '--expect', 'short', '--by', 'Ana', '--via', 'bot'])).toBe('invalid_fingerprint');
  expect(await refusal(['demo', '--preview'], f.root, { container: 'docker' })).toBe('host_only');
  expect(await refusal(['demo', ...yes], f.root, { container: 'docker' })).toBe('host_only');
  expect((await f.run(['approve', 'demo'])).exitCode).toBe(0);
  write(path.join(f.p, '.hermit/config.json'), '{"agent_name":"demo","docker":{"packages":["Fake Secret Value"]}, fake-secret-value');
  const broken = await f.run(['approve', 'demo', '--preview', '--json']);
  expect(broken).toMatchObject({ exitCode: 1, stderr: '' });
  expect(answer(broken).error).toBe('review_failed');
  expect(broken.stdout).not.toMatch(/fake.secret/i);
  write(path.join(f.core, 'scripts/approve.ts'), 'console.error("[hermit] usage"); process.exitCode = 1;');
  expect(await refusal(['demo', '--preview'])).toBe('core_too_old');
  fs.unlinkSync(path.join(f.core, 'scripts/approve.ts'));
  expect(await refusal(['demo', ...yes])).toBe('core_too_old');
  expect((await f.run(['approve', 'demo', '--preview'])).stderr).toContain('Run `hermitd update` first');
  expect(f.calls()).toBe('');
});
test('an agent registered under a flag name cannot turn a preview into an approval', async () => {
  const f = fixture();
  const other = f.project('other', '--preview');
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(other, 'docker-compose.hermit.yml'), 'services: {}');
  f.register([f.p, other]);
  expect(answer(await f.run(['approve', '--preview', '--json'], f.p))).toMatchObject({ project_dir: f.p, status: 'no_baseline' });
  expect(fs.existsSync(path.join(f.root, '.claude/hermitd/approvals'))).toBe(false);
});
test('setup opens a project-scope skill with user settings even when the skill matches an agent name', async () => {
  const f = fixture();
  f.register([f.p, f.project('docker-security')]);
  expect((await f.run(['setup', 'docker-security'], f.p)).exitCode).toBe(0);
  expect(f.calls()).toBe(`setup|${f.p}|--config=/dev/null --no-env-file|--setting-sources user --plugin-dir ${f.core} /hermitd:docker-security\n`);
});
test('setup for a user-scope install relies on the enabled plugin and accepts no skill', async () => {
  const f = fixture();
  write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'user', enabled: true, installPath: f.core }]));
  expect((await f.run(['setup'], f.p)).exitCode).toBe(0);
  expect(f.calls()).toBe(`setup|${f.p}|--config=/dev/null --no-env-file|--setting-sources user\n`);
});
for (const docker of [false, true]) {
  test(`setup warns about an in-project plugin and continues (Docker=${docker})`, async () => {
    const f = fixture();
    const installPath = path.join(f.p, 'plugin');
    fs.mkdirSync(installPath);
    if (docker) write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
    write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'project', enabled: true, projectPath: f.p, installPath }]));
    const result = await f.run(['setup'], f.p);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.trim().split('\n')).toEqual([
      '[hermit] Warning: this project contains the host Claude configuration or plugin. The agent can change code the host runs.',
    ]);
    expect(f.calls()).toContain(`--setting-sources user --plugin-dir ${installPath}`);
  });
}
test('setup is host-only before resolving a project or skill', async () => {
  const f = fixture();
  const result = await f.run(['setup', 'docker-security'], f.root, { container: 'docker' });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({ error: 'host_only' });
  expect(f.calls()).toBe('');
});

test('Docker Continue precedes approval and passes the attempt and actor only through the environment', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const envFile = path.join(f.root, 'update-env');
  write(path.join(f.fresh, 'scripts/hermitd-docker.sh'), `#!/bin/sh
printf '%s|%s|%s\\n' "$HERMIT_UPGRADE_ATTEMPT" "$HERMIT_UPGRADE_ACTOR" "$*" > "$UPDATE_ENV"
`);
  const result = await f.run(['update', 'demo', '--actor', 'fleet:observer'], f.root,
    { UPDATE_ENV: envFile }, { input: 'yes\n', timeoutMs: 2000 });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.indexOf('Update plan (installed versions)')).toBeLessThan(result.stdout.indexOf('Continue?'));
  expect(result.stdout.indexOf('Continue?')).toBeLessThan(result.stdout.indexOf('Recorded Docker approval baseline'));
  const dir = path.join(f.p, '.hermit');
  const attempt = current(dir)!;
  expect(attempt.requested_by).toEqual({ kind: 'fleet', id: 'observer' });
  expect(readReceipt(dir, attempt.attempt_id).filter(event => event.event === 'stage').map(event => event.stage))
    .toEqual(['confirmed', 'awaiting_approval', 'approved']);
  expect(fs.readFileSync(envFile, 'utf8')).toBe(`${attempt.attempt_id}|fleet:observer|update --yes\n`);
  expect(f.calls()).toContain('update-host');
});

test('Docker Continue timeout records cancellation and never moves the host pin', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const result = await f.run(['update', 'demo'], f.root, {}, { timeoutMs: 20 });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('Aborted');
  expect(f.calls()).toBe('');
  const dir = path.join(f.p, '.hermit');
  expect(current(dir)).toBeFalsy();
  const attempt = listAttempts(dir)[0];
  expect(readReceipt(dir, attempt.attempt_id).at(-1)).toMatchObject({ event: 'cancelled', reason: 'confirmation_timeout' });
});

test('dry runs and updates without eligible host pins do not mint an attempt', async () => {
  const f = fixture();
  const dir = path.join(f.p, '.hermit');
  expect((await f.run(['update', 'demo', '--dry-run'])).exitCode).toBe(0);
  expect(current(dir)).toBeNull();
  const list = JSON.parse(fs.readFileSync(f.env.LIST, 'utf8'));
  list[0].scope = 'user';
  delete list[0].projectPath;
  fs.writeFileSync(f.env.LIST, JSON.stringify(list));
  const result = await f.run(['update', 'demo', '--yes']);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('Nothing to update');
  expect(current(dir)).toBeNull();
});

// hermitd audit: a fresh headless session that cannot write, launched from the installed core.
const AUDIT_SCHEMA = '{"type":"object"}';
function auditFixture() {
  const f = fixture();
  write(path.join(f.core, 'skills/hermit-audit/SKILL.md'), '---\nname: hermit-audit\n---\n');
  write(path.join(f.core, 'skills/hermit-audit/report.schema.json'), AUDIT_SCHEMA);
  write(path.join(f.p, '.claude/settings.json'), JSON.stringify({ permissions: { deny: ['Bash(rm *)', 'Read(secrets/**)'] } }));
  write(path.join(f.p, '.claude/settings.local.json'), JSON.stringify({ permissions: { deny: ['WebFetch', 'Bash(rm *)'] } }));
  write(path.join(f.p, '.env'), 'DOTENV_MARK=from-dotenv\n');
  write(path.join(f.p, '.hermit/state/runtime.json'), JSON.stringify({ config_dir: path.join(f.root, 'agent-config') }));
  const envelope = (body: object) => { const file = path.join(f.root, 'envelope.json'); write(file, JSON.stringify(body)); return file; };
  const args = () => f.calls().split('\n').filter(l => l.startsWith('arg:')).map(l => l.slice(4));
  const envLine = () => f.calls().split('\n').find(l => l.startsWith('env:'))?.slice(4);
  return { ...f, envelope, args, envLine };
}
const auditSettings = JSON.stringify({ disableAllHooks: true, permissions: { deny: [
  'Bash(rm *)', 'Read(secrets/**)', 'WebFetch',
  ...['Read', 'Grep', 'Glob'].flatMap(tool => ['.env*', '.claude.local/**', '.hermit/state/helper-settings.json'].map(glob => `${tool}(${glob})`)),
] } });
const launchLine = (install: string, prompt: string, tail: string[] = []) => [
  '-p', prompt,
  '--restricted', '--plugin-dir', install, '--add-dir', path.join(install, 'skills/hermit-audit'),
  '--permission-mode', 'dontAsk',
  '--tools', 'Read,Grep,Glob,Bash',
  '--allowedTools', 'Bash(.hermit/bin/hermitd-run hermit-audit *)',
  '--strict-mcp-config', '--no-session-persistence',
  '--settings', auditSettings,
  '--max-turns', '40', '--output-format', 'json',
  ...tail,
];

test('audit launches the exact read-only line for a host agent, without the project .env', async () => {
  const f = auditFixture();
  const env = { ENVELOPE: f.envelope({ type: 'result', subtype: 'success', is_error: false, result: 'Audit report text' }), HERMIT_RESIDENT: '1', EVAL_HERMIT_RESIDENT: '1' };
  const result = await f.run(['audit', 'demo'], f.root, env);
  expect(result).toMatchObject({ exitCode: 0, stdout: 'Audit report text\n' });
  expect(f.args()).toEqual(launchLine(f.core, '/hermitd:hermit-audit --inline --days 14'));
  expect(f.envLine()).toBe(`${f.p}|${f.core}|${path.join(f.root, 'agent-config')}|unset|unset`);
});

test('setup and audit keep Bun isolation and give claude a non-terminal stderr', async () => {
  const f = auditFixture();
  write(f.env.LIST, JSON.stringify([{ id: 'hermitd@mp', scope: 'user', enabled: true, installPath: f.core }]));
  const record = path.join(f.root, 'claude-record');
  const extra = { RECORD_CLAUDE: record, CLAUDE_STDERR: 'claude-said', ENVELOPE: f.envelope({ type: 'result', subtype: 'success', is_error: false, result: 'Audit report text' }) };
  for (const [args, launch] of [[['setup'], '--setting-sources user'], [['audit', 'demo'], '-p /hermitd:hermit-audit --inline --days 14']] as const) {
    if (fs.existsSync(record)) fs.unlinkSync(record);
    const r = await f.run([...args], f.p, extra, undefined, true);
    expect(r).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('claude-said') });
    expect(fs.readFileSync(record, 'utf8').split('\n').filter(line => line.startsWith(launch + '|')))
      .toEqual([`${launch}|--config=/dev/null --no-env-file|pipe`]);
  }
});

test('audit adds --model, --effort and the schema only when given', async () => {
  const f = auditFixture();
  const env = { ENVELOPE: f.envelope({ type: 'result', subtype: 'success', is_error: false, structured_output: { verdict: 'ok' } }) };
  const result = await f.run(['audit', 'demo', '--days', '7', '--json', '--model', 'opus', '--effort', 'high'], f.root, env);
  expect(result).toMatchObject({ exitCode: 0 });
  expect(JSON.parse(result.stdout)).toEqual({ verdict: 'ok' });
  expect(f.args()).toEqual(launchLine(f.core, '/hermitd:hermit-audit --inline --days 7 --json',
    ['--model', 'opus', '--effort', 'high', '--json-schema', AUDIT_SCHEMA]));
});

test('audit honors a HERMIT_PLUGIN_ROOT that names a core plugin root', async () => {
  const f = auditFixture();
  const branch = path.join(f.root, 'branch-core');
  write(path.join(branch, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'hermitd' }));
  write(path.join(branch, 'skills/hermit-audit/SKILL.md'), 'x');
  const env = { ENVELOPE: f.envelope({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }), HERMIT_PLUGIN_ROOT: branch };
  expect((await f.run(['audit'], f.p, env)).exitCode).toBe(0);
  expect(f.args()).toEqual(launchLine(branch, '/hermitd:hermit-audit --inline --days 14'));
  expect(f.envLine()?.split('|')[1]).toBe(branch);
});

for (const [name, body, extra, token] of [
  ['max turns', { type: 'result', subtype: 'error_max_turns', is_error: true }, { CLAUDE_EXIT: '1' }, 'audit_max_turns'],
  ['is_error', { type: 'result', subtype: 'success', is_error: true, result: 'x' }, {}, 'audit_failed'],
  ['non-zero exit', { type: 'result', subtype: 'success', is_error: false, result: 'x' }, { CLAUDE_EXIT: '2' }, 'audit_failed'],
] as const) {
  test(`audit fails without a report on ${name}`, async () => {
    const f = auditFixture();
    const result = await f.run(['audit', 'demo'], f.root, { ENVELOPE: f.envelope(body), ...extra });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error: token });
  });
}

test('audit --json fails when structured_output is missing, and on an unparseable envelope', async () => {
  const f = auditFixture();
  const missing = await f.run(['audit', 'demo', '--json'], f.root, { ENVELOPE: f.envelope({ type: 'result', subtype: 'success', is_error: false, result: 'text' }) });
  expect(missing.exitCode).toBe(1);
  expect(JSON.parse(missing.stdout)).toEqual({ error: 'audit_no_structured_output' });
  const garbled = path.join(f.root, 'garbled');
  write(garbled, 'not json');
  const bad = await f.run(['audit', 'demo'], f.root, { ENVELOPE: garbled });
  expect(bad.exitCode).toBe(1);
  expect(JSON.parse(bad.stdout)).toEqual({ error: 'audit_output_unparseable' });
});

test('audit refuses an older core and an unknown agent', async () => {
  const f = auditFixture();
  fs.rmSync(path.join(f.core, 'skills/hermit-audit'), { recursive: true });
  const old = await f.run(['audit', 'demo'], f.root);
  expect(old.exitCode).toBe(1);
  expect(JSON.parse(old.stdout)).toEqual({ error: 'core_predates_audit' });
  expect(old.stderr).toContain('hermitd update');
  const unknown = await f.run(['audit', 'nobody'], f.root);
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr).toContain('Unknown hermit: nobody');
  expect(f.args()).toEqual([]);
});

test('audit hands a Docker agent path-free options and unwraps the envelope', async () => {
  const f = auditFixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.core, 'scripts/hermitd-docker.sh'), `for a in "$@"; do printf 'docker-arg:%s\\n' "$a" >> "$CALLS"; done\ncat "$ENVELOPE"\n`);
  const env = { ENVELOPE: f.envelope({ type: 'result', subtype: 'success', is_error: false, result: 'Docker report' }) };
  const result = await f.run(['audit', 'demo', '--model', 'haiku'], f.root, env);
  expect(result).toMatchObject({ exitCode: 0, stdout: 'Docker report\n' });
  const dockerArgs = f.calls().split('\n').filter(l => l.startsWith('docker-arg:')).map(l => l.slice('docker-arg:'.length));
  expect(dockerArgs).toEqual(['audit', '--days', '14', '--model', 'haiku', '--settings', auditSettings]);
  expect(f.args()).toEqual([]);
});

function costFixture() {
  const f = fixture();
  const dir = path.join(f.p, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  return { f, dir, log: costLogPath(dir), index: costIndexPath(dir) };
}

test('list and status JSON share estimated spend without repairing stale state or changing text', async () => {
  const { f, dir, log, index } = costFixture();
  // Keep the row and both subprocesses well away from local midnight, even at month end.
  const now = new Date();
  const timezone = now.getUTCHours() < 18 ? 'UTC' : 'Pacific/Honolulu';
  write(path.join(dir, 'config.json'), JSON.stringify({ agent_name: 'demo', timezone }));
  const status = async () => JSON.parse((await f.run(['status', 'demo', '--json'])).stdout);
  const text = (await f.run(['status', 'demo'])).stdout;
  write(log, JSON.stringify({ timestamp: now.toISOString(), estimated_cost_usd: 2.5 }) + '\n');
  expect((await status()).cost).toBeNull();
  expect(fs.existsSync(index)).toBe(false);
  rebuildCostIndex(log, index, timezone, now);
  const expected = { timezone, last_7_days_usd: 2.5, month_to_date_usd: 2.5 };
  expect((await status()).cost).toEqual(expected);
  expect(JSON.parse((await f.run(['list', '--json'])).stdout)[0].cost).toEqual(expected);
  expect((await f.run(['status', 'demo'])).stdout).toBe(text);
  const before = fs.readFileSync(index, 'utf8');
  fs.appendFileSync(log, '\n');
  expect((await status()).cost).toBeNull();
  expect(fs.readFileSync(index, 'utf8')).toBe(before);
});

test('seven local dates span spring DST and month rollover without including an eighth date', () => {
  const { dir, log, index } = costFixture();
  const zone = 'Europe/Lisbon';
  const now = new Date('2026-03-31T23:15:00Z'); // April 1 locally
  write(log, ['2026-03-25T23:45Z', '2026-03-26T00:01Z', '2026-03-31T23:01Z']
    .map((timestamp, i) => JSON.stringify({ timestamp, estimated_cost_usd: i + 1 })).join('\n'));
  rebuildCostIndex(log, index, zone, now);
  expect(statusCost(dir, zone, now)).toEqual({ timezone: zone, last_7_days_usd: 5, month_to_date_usd: 3 });
  expect(statusCost(dir, 'UTC', now)).toBeNull();
});

test('zero spend is distinct from a malformed, incompatible or unreadable index', () => {
  const { dir, log, index } = costFixture();
  write(log, '');
  const empty = rebuildCostIndex(log, index);
  expect(statusCost(dir, 'UTC')).toEqual({ timezone: 'UTC', last_7_days_usd: 0, month_to_date_usd: 0 });
  for (const bad of ['{', JSON.stringify({ ...empty, version: 0 }), JSON.stringify({ ...empty, by_date: [] }),
    JSON.stringify({ ...empty, by_month: { '2026-01': { cost: '0' } } })]) {
    write(index, bad);
    expect(statusCost(dir, 'UTC', new Date('2026-01-03'))).toBeNull();
  }
  fs.unlinkSync(index);
  fs.mkdirSync(index);
  expect(statusCost(dir, 'UTC')).toBeNull();
});

test.each(['core', 'fresh'] as const)('Docker update checks the %s Bun minimum', async key => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f[key], '.claude-plugin/hermit-meta.json'), '{"required_bun_version":">=99.0.0"}');
  const r = await f.run(['update', 'demo', '--yes']);
  expect(r.exitCode).toBe(1);
  expect(r.stderr).toContain("below hermitd's minimum 99.0.0");
  const attempts = listAttempts(path.join(f.p, '.hermit'));
  if (key === 'core') {
    expect(attempts).toHaveLength(0);
    expect(r.stdout).not.toContain('Update plan');
    expect(f.calls()).toBe('');
  } else {
    expect(attempts[0].state).toBe('blocked');
    expect(f.calls()).toBe('refresh mp\nupdate-host\n');
    expect(r.stderr).toContain('rerun `hermitd update`');
  }
});

function lowBun(f: ReturnType<typeof fixture>, npm = false) {
  const dir = path.join(f.root, npm ? 'node_modules/bun/bin' : '.bun/bin');
  write(path.join(f.core, '.claude-plugin/hermit-meta.json'), '{"required_bun_version":">=1.5.0"}');
  write(path.join(f.root, 'version'), '1.4.5');
  write(path.join(dir, 'bun'), `#!/bin/sh
case "$1" in
  --version) cat "$HOME/version" ;;
  upgrade)
    echo "upgrade|$PWD|\${BUN_OPTIONS-unset}|\${DOTENV_MARK-unset}" >> "$CALLS"
    [ "$RESULT" != fail ] || exit 1
    echo "\${RESULT:-1.5.0}" > "$HOME/version" ;;
  *) echo "restart|$PWD|$BUN_OPTIONS" >> "$CALLS"; exec "${process.execPath}" "$@" ;;
esac
`);
  return { PATH: dir + ':' + f.env.PATH, BUN_OPTIONS: '--config=/dev/null --no-env-file' };
}

const ready = { id: 'runtime', status: 'ok', detail: 'ready' };
test('Docker doctor puts old host Bun first even with a healthy container', async () => {
  const f = dockerDoctorFixture();
  write(f.report, JSON.stringify({ checks: [ready] }));
  const env = { ...lowBun(f), DOCKER_LIVE: 'hermit' };
  const r = await f.run(['doctor'], f.p, env);
  expect(r.exitCode).toBe(1);
  expect(r.stdout).toStartWith('1. fail host-bun: Bun 1.4.5');
  expect(r.stdout).toContain(Bun.$.escape(f.root + '/.bun/bin/bun') + ' upgrade');
  for (const tty of [false, true]) {
    const id = tty ? mint(path.join(f.p, '.hermit'), { source: 'update' }).attempt_id : '';
    const fix = await f.run(['doctor', '--fix'], f.p, { ...env, HERMIT_UPGRADE_ATTEMPT: id }, undefined, tty);
    expect(fix.stdout).toContain(tty ? 'during update' : 'needs a terminal');
    expect(f.calls()).not.toContain('upgrade|');
  }
});

test.each(['1.5.0', 'fail', '1.4.5', 'npm'])('host upgrade result %s', async result => {
  const f = doctorFixture([ready]);
  write(path.join(f.p, '.env'), 'DOTENV_MARK=unsafe');
  const env = { ...lowBun(f, result === 'npm'), RESULT: result };
  const r = await f.run(['doctor', '--fix'], f.p, env, undefined, true);
  if (result === 'npm') {
    expect(r.stdout).toContain('npm install -g bun@latest');
    expect(f.calls()).not.toContain('upgrade|');
    return;
  }
  expect(f.calls()).toContain('upgrade|/|unset|unset');
  if (result === '1.5.0') {
    expect(r.stdout).toContain('Bun is now 1.5.0');
    expect(r.stdout).toContain('hermitd restart');
    expect(f.calls()).toContain(`restart|${f.p}|${env.BUN_OPTIONS}`);
    expect(r.exitCode).toBe(0);
  } else {
    expect(r.stdout).toContain('Bun upgrade failed');
    expect(f.calls()).not.toContain('restart|');
  }
});

test('host-core compares installed versions and ignores container upgrade requests', async () => {
  const f = dockerDoctorFixture();
  write(path.join(f.core, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.0.0"}');
  for (const version of ['2.0.0', '1.0.0', '']) {
    const rows = [{ id: 'host-bun', status: 'fail', detail: 'fake', fix: 'bun-upgrade' }];
    write(f.report, JSON.stringify({ checks: version ? [...rows, { ...gap, installed_version: version }] : rows }));
    const r = await f.run(['doctor', '--fix'], f.p, {}, undefined, true);
    expect(r.stdout.includes('claude plugin update hermitd@mp --scope project')).toBe(version === '2.0.0');
    expect(r.stdout).toContain('bun-upgrade: skipped: unknown repair');
  }
});

test('pending approval with a stopped container needs a terminal and a yes, rebuild owns its review', async () => {
  const f = dockerDoctorFixture();
  await f.run(['approve'], f.p);
  write(path.join(f.p, 'docker-compose.override.yml'), 'services: {}');
  await f.run(['approve'], f.p);
  write(f.report, JSON.stringify({ checks: [downContainer] }));
  const skipped = await f.run(['doctor', '--fix'], f.p);
  expect(skipped.stdout).toContain('docker-approval: skipped: needs a terminal');
  const declined = await f.run(['doctor', '--fix'], f.p, {}, { input: 'n\n', timeoutMs: 2000 }, true);
  expect(declined.stdout).toContain('Apply these changes?');
  expect(declined.stdout).toContain('warn docker-approval: A Docker change is waiting');
  write(f.report, JSON.stringify({ checks: [downContainer, badImage] }));
  const rebuild = await f.run(['doctor', '--fix'], f.p, {}, { input: 'n\n', timeoutMs: 2000 }, true);
  expect(rebuild.stdout).not.toContain('Opening the review');
  expect(f.calls()).toContain('doctor rebuild');
});

test('Docker inspection failures retain the daemon message', async () => {
  const f = dockerDoctorFixture();
  write(path.join(f.bin, 'docker'), '#!/bin/sh\necho daemon-unavailable >&2\nexit 1');
  expect((await f.run(['doctor'], f.p)).stderr).toContain('daemon-unavailable');
});

test.each(['local', 'project', 'user'])('older %s host selects the scoped remedy before Docker approval', async scope => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const list = JSON.parse(fs.readFileSync(f.env.LIST, 'utf8'));
  list[0].scope = scope;
  write(f.env.LIST, JSON.stringify(list));
  write(path.join(f.core, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.0.0"}');
  write(path.join(f.fresh, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.4.51"}');
  write(path.join(f.core, 'scripts/approve.ts'), 'throw new Error("old approval ran")');
  const command = '`claude plugin marketplace update mp && ' + (scope === 'user' ? 'claude plugin install hermitd@mp --scope local`' : 'claude plugin update hermitd@mp --scope ' + scope + '`');
  expect((await f.run(['update', 'demo', '--yes', '--cc-only'])).stderr).toContain(command);
  expect(f.calls()).toBe('');
  const result = await f.run(['update', 'demo', '--yes']);
  if (scope === 'user') {
    expect(result.stderr).toContain(command);
    expect(result.exitCode).toBe(42);
    expect(f.calls()).toBe('');
  } else {
    expect(result.exitCode).toBe(0);
    expect(f.calls()).toBe(`refresh mp\nupdate-host\nfresh|${f.p}|update --yes\n`);
  }
});

test('a Docker update that skips a current user-scope host prints the command for this project', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  const list = JSON.parse(fs.readFileSync(f.env.LIST, 'utf8'));
  const registry = path.join(f.root, 'agent-list.json');
  write(registry, JSON.stringify(list));
  list[0].scope = 'user';
  write(f.env.LIST, JSON.stringify(list));
  const result = await f.run(['update', 'demo', '--yes'], f.root, { AGENT_LIST: registry });
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain('Skipping shared user-scope host update.');
  expect(result.stderr).toContain('`claude plugin marketplace update mp && claude plugin install hermitd@mp --scope local`');
  expect(f.calls()).not.toContain('update-host');
});

test.each(['rebuild', undefined])('doctor filters stale container approval guidance with image fix %s', async fix => {
  const f = dockerDoctorFixture();
  write(path.join(f.core, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.0.0"}');
  write(path.join(f.p, 'Dockerfile.hermit'), '# Generated by hermitd 999.0.0\nFROM scratch');
  write(f.report, JSON.stringify({ checks: [{ ...badImage, fix, diagnosis: badImage.detail, detail: badImage.detail + ' REBUILD_HINT' }, { id: 'docker-approval', status: 'warn', detail: 'Run hermitd approve' }] }));
  const r = await f.run(['doctor', '--fix'], f.p, {}, undefined, true);
  expect(r.stdout).toContain('claude plugin update hermitd@mp --scope project');
  expect(r.stdout).not.toContain('Run hermitd approve');
  expect(r.stdout).toContain('bun: command not found');
  expect(r.stdout).not.toContain('REBUILD_HINT');
  expect(f.calls()).not.toContain('doctor rebuild');
});

test('behind host refuses stale catalog results and only refreshes after confirmation', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  for (const root of [f.core, f.fresh]) write(path.join(root, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.0.0"}');
  expect((await f.run(['update', 'demo', '--dry-run'])).exitCode).toBe(0);
  expect((await f.run(['update', 'demo'], f.root, {}, { input: 'n\n', timeoutMs: 2000 })).exitCode).toBe(0);
  expect(f.calls()).toBe(`old|${f.p}|update --dry-run\n`);
  const result = await f.run(['update', 'demo', '--yes']);
  expect(result.exitCode).toBe(42);
  expect(result.stderr).toContain('still behind');
  expect(f.calls()).toEndWith('refresh mp\nupdate-host\n');
});

test('doctor retains unrelated checks when renderer comparison fails', async () => {
  const f = dockerDoctorFixture();
  write(path.join(f.core, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.0.0"}');
  expect((await f.run(['approve'], f.p)).exitCode).toBe(0);
  write(path.join(f.p, 'Dockerfile.hermit'), '# Generated by hermitd 999.0.0\nFROM scratch');
  write(path.join(f.p, '.hermit/config.json'), '{');
  write(path.join(f.p, '.hermit/state/docker-approval.json'), '{"status":"pending","candidate":"real"}');
  write(f.report, JSON.stringify({ checks: [{ id: 'other', status: 'warn', detail: 'keep this warning' }] }));
  const r = await f.run(['doctor'], f.p);
  expect(r.stdout).toContain('keep this warning');
  expect(r.stdout).toContain('docker-inputs');
  expect(r.stdout).toContain('waiting for your approval');
});

test('effective container core is independent of the host registry and user ordering', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  write(path.join(f.core, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.0.0"}');
  const list = JSON.parse(fs.readFileSync(f.env.LIST, 'utf8'));
  const registry = path.join(f.root, 'agent-list.json');
  write(registry, JSON.stringify([{ ...list[0], scope: 'user', version: '0.8.0' },
    { ...list[0], scope: 'local', version: '2.0.0' }]));
  const result = await f.run(['update', 'demo', '--yes', '--cc-only'], f.root, { AGENT_LIST: registry });
  expect(result.exitCode).toBe(42);
  expect(result.stdout).toContain("agent's 2.0.0");
  expect(f.calls()).toBe('');
});

test('doctor retains approved but undeployed inputs under version-only drift', async () => {
  const f = dockerDoctorFixture();
  write(path.join(f.core, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.0.0"}');
  write(path.join(f.p, '.hermit/config.json'), '{"channels":{},"docker":{"packages":[]}}');
  const files = ['Dockerfile.hermit', 'docker-compose.hermit.yml'];
  for (const name of files) write(path.join(f.p, name), '# Generated by hermitd 0.0.1\n');
  expect((await f.run(['approve'], f.p)).exitCode).toBe(0);
  const { appliedSet } = await import('../scripts/lib/approval');
  const old = appliedSet(f.p, path.join(f.root, '.claude'))!;
  for (const name of files) {
    write(path.join(f.p, name), fs.readFileSync(path.join(old, name), 'utf8').replace(/hermitd \d+\.\d+\.\d+/, 'hermitd 999.0.0'));
  }
  write(f.report, JSON.stringify({ checks: [downContainer] }));
  const r = await f.run(['doctor'], f.p);
  expect(r.stdout).toContain('Approved Docker changes have not started yet');
  expect(r.stdout).toContain('behind Docker renderer');
  expect(r.stdout).toContain('hermitd restart --build');
  fs.appendFileSync(path.join(f.p, files[0]), 'RUN false\n');
  const blocked = await f.run(['doctor'], f.p);
  expect(blocked.stdout).toContain('behind Docker renderer');
  expect(blocked.stdout).not.toContain('hermitd restart --build');
  expect(blocked.stdout).not.toContain('hermitd start --build');
});

test('cc-only can repair a broken CLI unless a newer renderer establishes skew', async () => {
  const f = fixture();
  write(path.join(f.p, 'docker-compose.hermit.yml'), 'services: {}');
  for (const root of [f.core, f.fresh]) write(path.join(root, '.claude-plugin/plugin.json'), '{"name":"hermitd","version":"1.0.0"}');
  const env = { AGENT_LIST: path.join(f.root, 'missing') };
  const args = ['update', 'demo', '--yes', '--cc-only'];
  expect((await f.run(args, f.root, env)).exitCode).toBe(0);
  const before = f.calls();
  expect(before).toContain('update --cc-only --yes');
  write(path.join(f.p, 'Dockerfile.hermit'), '# Generated by hermitd 999.0.0\nFROM scratch');
  const refused = await f.run(args, f.root, env);
  expect(refused.exitCode).toBe(42);
  expect(refused.stderr).toContain('claude plugin update hermitd@mp --scope project');
  expect(f.calls()).toBe(before);
});

test('outside alarm status stays local even with restart disabled', async () => {
  const f = doctorFixture([runtimeOk]);
  write(path.join(f.p, '.hermit/config.json'), JSON.stringify({ watchdog: { ping_url_env: 'OUTSIDE_URL' } }));
  write(path.join(f.p, '.env'), 'OUTSIDE_URL=https://example.invalid/private-marker');
  write(path.join(f.p, '.hermit/state/watchdog-ping.json'), '{"name":"OUTSIDE_URL","result":"timeout"}');
  const result = await f.run(['doctor'], f.p);
  expect(result.stdout).toContain('watchdog-ping: configured restart_disabled last=timeout');
  expect(result.stdout + result.stderr).not.toContain('private-marker');
  expect(JSON.parse((await f.run(['doctor', '--json'], f.p)).stdout).checks).toEqual([runtimeOk]);
});

// The profile a session recorded: a folder of its own, Claude's default, or none before its first session.
for (const [agent, runtime, own] of [
  ['a custom folder', { config_dir: '/agent/profile', env_auth: false }, '/agent/profile'],
  ['the default folder', { env_auth: false }, 'unset'],
  ['no record', {}, '/shell/profile'],
] as const) {
  test(`commands from another profile's shell use the agent's own: ${agent}`, async () => {
    const f = auditFixture();
    write(path.join(f.p, '.hermit/state/runtime.json'), JSON.stringify(runtime));
    write(path.join(f.root, 'other-list.json'), JSON.stringify([{ id: 'hermitd@mp', scope: 'project', enabled: true, projectPath: '/elsewhere', installPath: f.core }]));
    const record = (what: string) => `printf '%s|%s\\n' "${what}" "\${CLAUDE_CONFIG_DIR-unset}" >> "$CALLS"\n`;
    // Only the agent's own profile has hermitd for this folder.
    write(path.join(f.bin, 'claude'), `#!/bin/sh
${record('claude $1 $2')}case "$1 $2" in
  "plugin list") if [ "\${CLAUDE_CONFIG_DIR-unset}" = "${own}" ]; then cat "$LIST"; else cat "${f.root}/other-list.json"; fi ;;
  -p*) cat "$ENVELOPE" ;;
esac
`);
    for (const name of ['start', 'stop', 'run']) write(path.join(f.p, `.hermit/bin/hermitd-${name}`), `#!/bin/sh\n${record(`${name} $1`)}`);
    write(path.join(f.core, 'scripts/hermitd-update.sh'), record('update-script'));
    write(path.join(f.core, 'scripts/doctor-check.ts'), `import fs from 'node:fs';
fs.appendFileSync(process.env.CALLS!, 'doctor-check|' + (process.env.CLAUDE_CONFIG_DIR ?? 'unset') + '\\n');
console.log('{"checks":[{"id":"runtime","status":"ok","detail":"ready"}]}');
`);
    const env = { CLAUDE_CONFIG_DIR: '/shell/profile', ENVELOPE: f.envelope({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }) };
    const cases: [string[], string][] = [
      [['doctor'], 'doctor-check'], [['audit'], 'claude -p /hermitd:hermit-audit'], [['agents'], 'claude agents '],
      [['restart'], 'start '], [['update', '--yes'], 'update-script'],
      [['run', 'backup', 'status'], 'run backup'], [['run', 'setup-token-mint', 'status'], 'run setup-token-mint'],
      // Starting from another profile's shell is how an agent is moved there.
      [['start'], 'start '],
    ];
    for (const [args, reached] of cases) {
      const log = path.join(f.root, 'calls');
      if (fs.existsSync(log)) fs.unlinkSync(log);
      const r = await f.run(args, f.p, env);
      const calls = f.calls().trim().split('\n').map(line => line.split('|'));
      const profile = args[0] === 'start' ? '/shell/profile' : own;
      expect([args, r.exitCode, r.stderr, calls.some(([what]) => what.startsWith(reached)), [...new Set(calls.map(call => call[1]))]])
        .toEqual([args, 0, r.stderr, true, [profile]]);
    }
  });
}
test('a damaged runtime record does not keep a command from running', async () => {
  const f = fixture();
  write(path.join(f.p, '.hermit/state/runtime.json'), '{');
  expect(await f.run(['run', 'backup', 'status'], f.p)).toMatchObject({ exitCode: 0, stderr: '' });
  expect(f.calls()).toBe(`run|${f.p}|backup status\n`);
});
test("register keeps to the shell's profile", async () => {
  const f = fixture();
  const profile = (name: string) => path.join(f.root, name);
  write(path.join(f.p, '.hermit/state/runtime.json'), JSON.stringify({ config_dir: profile('agent'), env_auth: false }));
  const r = await f.run(['register'], f.p, { CLAUDE_CONFIG_DIR: profile('shell'), CLAUDE_CODE_PLUGIN_CACHE_DIR: '' });
  expect(r).toMatchObject({ exitCode: 0 });
  expect(fs.existsSync(path.join(profile('shell'), 'plugins/data'))).toBe(true);
  expect(fs.existsSync(profile('agent'))).toBe(false);
});
