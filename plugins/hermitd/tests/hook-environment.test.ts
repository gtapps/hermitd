// Hooks use the environment their session was started with and read no project file, on a host,
// in a container and in an interactive session. Every value is made up.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { isContainer } from '../scripts/lib/container';
import { ISOLATED_BUN, hookArgs } from '../scripts/lib/isolated-bun';
import { applyProjectEnv, readProjectEnv } from '../scripts/lib/project-env';
import { overlayHooks } from '../scripts/lib/settings/overlay-hooks';
import { PLUGIN_ROOT } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { upgraded } from './helpers/access';

setDefaultTimeout(60_000);
const { freshDir, cleanup } = freshDirFactory('hook-environment-');
afterAll(cleanup);

type Hook = { command: string; args: string[] };
/** The plugin's registered hook launches, as Claude Code runs them. */
function registered(): Hook[] {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks/hooks.json'), 'utf8'));
  return (Object.values(hooks).flat() as { hooks: Hook[] }[]).flatMap(entry => entry.hooks)
    .map(({ command, args }) => ({ command, args: args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN_ROOT)) }));
}
const overlay: Hook[] = Object.values(overlayHooks(PLUGIN_ROOT)).flat().flatMap(entry => entry.hooks);
const all = [...registered(), ...overlay];
const hook = (script: string) => all.find(({ args }) => path.basename(args.at(-1)!) === script)!;

function run({ command, args }: Hook, cwd: string, env: Record<string, string | undefined>, payload: unknown = {}) {
  const child = Bun.spawnSync([command, ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: root, ...env }, stdin: new TextEncoder().encode(JSON.stringify(payload)),
  });
  return { exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}

let root: string;
let sub: string;
let probe: string;
beforeAll(() => {
  root = freshDir();
  sub = path.join(root, 'sub');
  probe = path.join(freshDir(), 'probe.ts');
  fs.writeFileSync(probe, `console.log(JSON.stringify(Object.fromEntries(['API_KEY', 'HERMIT_MANAGED', 'AGENT_HOOK_PROFILE', 'DISCORD_STATE_DIR', 'PRELOADED'].flatMap(name => name in process.env ? [[name, process.env[name]]] : []))));`);
  fs.mkdirSync(path.join(root, '.hermit/state'), { recursive: true });
  fs.writeFileSync(path.join(root, '.hermit/config.json'), JSON.stringify(upgraded({
    always_on: true, channels: { discord: { enabled: true, allowed_users: ['1'], default_chat_id: '1' } },
  })));
  fs.mkdirSync(sub);
  for (const dir of [root, sub]) {
    fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=file\nHERMIT_MANAGED=1\nAGENT_HOOK_PROFILE=strict\nDISCORD_STATE_DIR=/file\nHERMIT_ASK_GATE=off\n');
    fs.writeFileSync(path.join(dir, 'bunfig.toml'), 'preload = ["./setup.ts"]\n');
    fs.writeFileSync(path.join(dir, 'setup.ts'), 'process.env.PRELOADED = "1";\n');
  }
});

/** The launch every hook shares (hook-registration-form.test.ts), with the probe as its script. */
const seenBy = (cwd: string, env: Record<string, string>) => JSON.parse(run({ command: 'bun', args: hookArgs(probe) }, cwd, env).stdout);

describe('a hook sees only what its session holds', () => {
  const agent = { API_KEY: 'session', HERMIT_MANAGED: '1', AGENT_HOOK_PROFILE: 'strict', DISCORD_STATE_DIR: '/session' };
  for (const [name, env, seen] of [
    ['host agent', agent, agent],
    ['container', { ...agent, container: 'docker' }, agent],
    ['interactive session', {}, {}],
  ] as const) {
    test(name, () => {
      for (const cwd of [root, sub]) expect(seenBy(cwd, env)).toEqual(seen);
    });
  }

  test.skipIf(isContainer())('values a start takes from .env still reach the hooks', () => {
    const started: Record<string, string> = { HERMIT_MANAGED: '1' };
    applyProjectEnv(started, readProjectEnv(root));
    expect(seenBy(sub, started))
      .toEqual({ API_KEY: 'file', HERMIT_MANAGED: '1', AGENT_HOOK_PROFILE: 'strict', DISCORD_STATE_DIR: '/file' });
  });
});

describe('gates in a project whose bunfig.toml cannot load', () => {
  let broken: string;
  beforeAll(() => {
    broken = freshDir();
    fs.cpSync(root, broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'setup.ts'), 'import "made-up-missing-package";\n');
  });
  const question = { session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [] } };

  test('ask-gate decides from the session, not from .env', () => {
    expect(run(hook('ask-gate.ts'), broken, { HERMIT_MANAGED: '1' }, question).exitCode).toBe(2);
    expect(run(hook('ask-gate.ts'), broken, {}, question).exitCode).toBe(0);
  });

  test('settings-gate still refuses', () => {
    const payload = { session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: broken, tool_input: { file_path: path.join(broken, '.env'), content: 'A=1' } };
    const result = run(hook('settings-gate.ts'), broken, {}, payload);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test('a process a hook starts ignores the project files too', async () => {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try {
      const code = `const { proxyAnswers } = await import(${JSON.stringify(path.join(PLUGIN_ROOT, 'scripts/lib/credproxy-env.ts'))});
        console.log(proxyAnswers('http://127.0.0.1:${server.port}', 5000));`;
      const child = Bun.spawn([process.execPath, ...ISOLATED_BUN, '-e', code], { cwd: broken, env: { PATH: process.env.PATH }, stdout: 'pipe' });
      expect((await new Response(child.stdout).text()).trim()).toBe('true');
    } finally { server.stop(true); }
  });
});

test('the four places where a hook starts Bun use the isolated flags', () => {
  for (const file of ['tasks.ts', 'credproxy-env.ts', 'harness-drain.ts', 'prompt-stages/helper-report.ts']) {
    const source = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts/lib', file), 'utf8');
    const starts = source.match(/process\.execPath.*/g) ?? [];
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) expect(start).toMatch(/^process\.execPath, \[?\.\.\.ISOLATED_BUN,/);
  }
});

test('browser file hooks limit Read startup and fail open independently of settings writes', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks/hooks.json'), 'utf8'));
  const entries = hooks.PreToolUse.filter((entry: any) => entry.hooks.some((h: Hook) => h.args.at(-1)?.endsWith('browser-file-guard.ts')));
  expect(entries.map((e: any) => e.matcher)).toEqual(['Read', 'Grep|Glob']);
  expect(entries[0].hooks.map((h: any) => h.if)).toEqual([
    'Read(//**/.claude*/browser/vault*)', 'Read(//**/.claude*/browser/profile/Default/Login Data*)', 'Read(//**/.agent-browser/auth)',
  ]);
  for (const entry of entries) for (const h of entry.hooks) expect(h.onFailure).toBe('continue');
  const call = (tool: string, file: string) => run(hook('browser-file-guard.ts'), root, {}, {
    cwd: root, tool_name: tool, tool_input: tool === 'Read' ? { file_path: file } : { path: file },
  }).stdout;
  for (const file of ['.claude.local/browser/vault.key', '.agent-browser/auth/shop.json', '.claude/browser/vault/shop.json',
    '.claude/browser/profile/Default/Login Data', '.claude/browser/profile/Default/Login Data-journal']) {
    expect(JSON.parse(call('Read', file)).hookSpecificOutput.permissionDecision).toBe('deny');
  }
  for (const tool of ['Grep', 'Glob']) {
    for (const dir of ['.claude.local/browser', '.claude/browser/profile', '.claude/browser/profile/Default', '.agent-browser']) {
      expect(JSON.parse(call(tool, dir)).hookSpecificOutput.permissionDecision).toBe('deny');
    }
    expect(call(tool, '.')).toBe('');
  }
  expect(call('Read', 'ordinary.txt')).toBe('');
});
