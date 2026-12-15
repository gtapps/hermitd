#!/usr/bin/env bun
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { browserSocketDir, browserDeployment, browserProfile, browserDataDir, browserHostPlatform, browserUserAgent, chromeBinaryVersion, installedBrowser, systemChrome, managedImageBrowser, MANAGED_BROWSER_MARKER, viewportOverrideMarker, type BrowserDeployment } from './lib/browser-runtime';
export { browserSocketDir } from './lib/browser-runtime';
import { ensureDisplay, type DisplayResult } from './browser-display';
import { hermitDir } from './lib/cc-compat';
import { browserLease, persistentChromeAlive, IDLE_CLOSE_HOLDER, type PendingStore } from './lib/browser-lease';
import { acquireLockWithWait, releaseLock, pidAlive as alive } from './lib/lockfile';
import { writeFileAtomic } from './lib/md-write';
import { failJson, flagValue, isHelp, printJson, printUsage, readHidden, readJson, readStdin, writeAll } from './lib/cli';
import { readProxyInfo } from './lib/credproxy-env';
import { privateEnvPath, upsertEnvVar } from './lib/env-file';
import { readSettledConfig } from './lib/config-read';
import { isUsableTimeZone } from './lib/time';
import { BROWSER_FLAGS, type BrowserSetting } from './lib/browser-pins';
import { recordFlowFailure } from './lib/flow-failures';

const LOGIN_USAGE: Record<LoginVerb, string> = {
  'save-login': "browser-agent save-login <name> --url '<login-url>' --username '<user>'   password on stdin, or typed at a terminal",
  'delete-login': 'browser-agent delete-login <name>',
};
const REAL_BINARY = `/usr/lib/node_modules/agent-browser/bin/agent-browser-linux-${process.arch}`;
// browser.chrome_args flags that would take over the wrapper's profile, debugging port, user agent
// or headed mode, or replace the metadata block. --user-agent is allowed once default_args is off.
const REFUSED_CHROME_ARGS = new Set([
  '--user-data-dir', '--profile-directory', '--remote-debugging-port', '--remote-debugging-address', '--remote-debugging-pipe', '--user-agent', '--headless',
  '--host-resolver-rules',
]);
// Extension code and disabled same-origin checks: allowed only when listed in browser.unsafe.
const UNSAFE_CHROME_ARGS = new Set(['--load-extension', '--disable-extensions-except', '--disable-web-security']);
// browser.options keys and command-line flags, one verdict each (see BROWSER_FLAGS).
const SETTING_BY_KEY = new Map(BROWSER_FLAGS.settings.flatMap(setting => setting.key ? [[setting.key, setting] as const] : []));
const SETTING_BY_FLAG = new Map(BROWSER_FLAGS.settings.flatMap(setting => setting.flags.map(flag => [flag, setting] as const)));
const OPTIONAL_BOOL_FLAGS = new Set(BROWSER_FLAGS.settings.flatMap(setting => setting.value ? [] : setting.flags));
// Commands whose detection a gate depends on.
const GATED_VERBS = new Set(['connect', 'doctor', 'poppy', 'skills', 'session', 'close', 'wait', 'set', 'save-login', 'delete-login', 'store-copied']);

/** An absolute path or a bare command name on PATH; Bun.which refuses directories and non-executables. */
function findExecutable(value: string, PATH: string): string | null {
  return !path.isAbsolute(value) && value.includes('/') ? null : Bun.which(value, { PATH });
}

/** Reserve admission while the CLI starts a daemon, without holding a long lock. */
function sessionAdmission(socketDir: string, session: string, remove = false): boolean {
  const file = path.join(socketDir, 'admissions.json');
  const lock = `${file}.lock`;
  if (!acquireLockWithWait(lock, 2000)) throw new Error('browser_lock_unavailable');
  try {
    const pending: Record<string, number[]> = readJson(file) ?? {};
    for (const [name, pids] of Object.entries(pending)) {
      pending[name] = pids.filter(pid => alive(pid) && !(remove && name === session && pid === process.pid));
      if (!pending[name].length) delete pending[name];
    }
    const live = new Set(Object.keys(pending));
    for (const name of fs.readdirSync(socketDir)) {
      if (!name.endsWith('.pid') || name === 'default.pid' || name === 'dashboard.pid') continue;
      // Tolerant read: another session's close can remove its file mid-scan.
      const pid = readJson(path.join(socketDir, name));
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) live.add(name.slice(0, -4));
    }
    if (!remove && !live.has(session) && live.size >= 3) return false;
    if (!remove) pending[session] = [...(pending[session] ?? []), process.pid];
    writeFileAtomic(file, JSON.stringify(pending) + '\n', 0o600);
    return true;
  } finally { releaseLock(lock); }
}

const STORE_SINK = 'data:text/html,<textarea id=p></textarea>';
const STORE_FIELD = '#p';

type StoreRequest = { name: string; file: string } | 'cancel' | 'bad_name' | 'bad_destination';
type StoreCommand = (step: string, args: string[]) => Promise<string>;

function refuseBrowserCommand(reason: string): number {
  printJson({ status: 'refused', reason });
  return 0;
}

async function overwriteClipboard(run: StoreCommand, placeholder: string): Promise<void> {
  await run('fill', ['fill', STORE_FIELD, placeholder]);
  await run('select', ['press', 'Control+a']);
  await run('copy', ['clipboard', 'copy']);
}

async function cleanStore(run: StoreCommand, placeholder: string, sinkOpen = false): Promise<void> {
  try {
    if (!sinkOpen) await run('open', ['open', STORE_SINK]);
    await overwriteClipboard(run, placeholder);
  } finally {
    await run('blank', ['open', 'about:blank']);
  }
}

async function storeCopied(request: StoreRequest, pending: PendingStore | undefined, projectRoot: string, run: StoreCommand,
  update: (store?: Omit<PendingStore, 'task' | 'handed_back'>) => void): Promise<number> {
  if (request === 'bad_name' || request === 'bad_destination') return refuseBrowserCommand(pending ? 'mismatch' : request);
  if (request !== 'cancel' && pending && (pending.name !== request.name || pending.file !== request.file)) {
    return refuseBrowserCommand('mismatch');
  }
  const placeholder = pending?.placeholder ?? randomUUID();
  let step = 'open';
  let temporaryTab = false;
  let sinkOpen = false;
  const command: StoreCommand = (name, args) => {
    step = name;
    return run(name, args);
  };
  const cleanup = async () => {
    let failed = false;
    // A preparation that failed outside its own tab copied nothing: leave the console page alone.
    if (pending || temporaryTab) {
      try { await cleanStore(run, placeholder, sinkOpen); } catch { failed = true; }
    }
    if (temporaryTab) {
      try { await run('tab_close', ['tab', 'close']); } catch { failed = true; }
    }
    if (pending) {
      try { update(); } catch { failed = true; }
    }
    return failed;
  };
  if (request === 'cancel') {
    if (pending) await cleanup();
    printJson({ status: 'cancelled' });
    return 0;
  }
  const { name, file } = request;
  let value: string;
  try {
    if (!pending) {
      await command('tab_new', ['tab', 'new', STORE_SINK]);
      temporaryTab = sinkOpen = true;
      await overwriteClipboard(command, placeholder);
      await command('tab_close', ['tab', 'close']);
      temporaryTab = sinkOpen = false;
      step = 'prepare';
      update({ name, file, placeholder });
    }
    if (!pending?.handed_back) {
      printJson({ status: 'armed', var: name });
      return 0;
    }
    await command('open', ['open', STORE_SINK]);
    sinkOpen = true;
    await command('click', ['click', STORE_FIELD]);
    await command('paste', ['clipboard', 'paste']);
    const output = await command('get_value', ['--json', 'get', 'value', STORE_FIELD]);
    const result = JSON.parse(output);
    if (result.success !== true || typeof result.data?.value !== 'string') throw new Error('invalid_result');
    value = result.data.value;
    let refusal: string | undefined;
    if (!value || value === placeholder) refusal = 'nothing_copied';
    else if (/[\r\n\u2028\u2029]/u.test(value)) refusal = 'multiline';
    else if (/[\s\p{Cc}]/u.test(value) || Buffer.byteLength(value) > 4096) refusal = 'bad_value';
    else if (privateEnvPath(projectRoot, file) !== file) refusal = 'bad_destination';
    if (refusal) {
      await cleanup();
      return refuseBrowserCommand(refusal);
    }
    step = 'write';
    upsertEnvVar(file, name, value);
  } catch {
    await cleanup();
    printJson({ error: `store_failed:${step}` });
    return 1;
  }
  const failed = await cleanup();
  printJson({ status: 'saved', var: name, length: value.length, ...(failed ? { cleanup: 'failed' } : {}) });
  return 0;
}

function vaultKey(dataDir: string): string {
  const file = path.join(dataDir, 'vault.key');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const pending = `${file}.${randomUUID()}`;
    // Publish the complete key without replacing a concurrent caller's key.
    fs.writeFileSync(pending, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    try {
      fs.linkSync(pending, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      fs.unlinkSync(pending);
    }
  }
  return fs.readFileSync(file, 'utf8');
}

function linkContainerVault(dataDir: string): boolean {
  const vault = path.join(dataDir, 'vault');
  const agentHome = path.join(homedir(), '.agent-browser');
  const auth = path.join(agentHome, 'auth');
  try {
    for (const dir of [vault, agentHome]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory()) return false;
      if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    }
    try {
      fs.symlinkSync(vault, auth, 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return path.resolve(agentHome, fs.readlinkSync(auth)) === vault;
  } catch {
    return false;
  }
}

type LoginVerb = 'save-login' | 'delete-login';

function listedLogins(output: string): { name: string; error?: unknown }[] | null {
  try {
    const result = JSON.parse(output);
    const profiles: unknown = result?.data?.profiles;
    if (result?.success !== true || !Array.isArray(profiles)) return null;
    return profiles.every(entry => typeof entry?.name === 'string') ? profiles : null;
  } catch {
    return null;
  }
}

async function changeLogin(
  verb: LoginVerb, args: string[], binary: string, env: NodeJS.ProcessEnv, socketDir: string,
): Promise<number> {
  const save = verb === 'save-login';
  const [name] = args;
  const url = flagValue(args, '--url');
  const username = flagValue(args, '--username');
  // Upstream also parses global flags after the command. Pass only literal values here.
  if (!name || name.startsWith('-') || !/^[a-zA-Z0-9_-]+$/.test(name)
    || (save ? args.length !== 5 || !url || !username || [url, username].some(value => value.startsWith('-')) : args.length !== 1)) {
    printJson({ error: 'login_failed:arguments' });
    return 1;
  }
  let step = 'password';
  try {
    let password: string | undefined;
    if (save) {
      // A terminal on stdin alone gets the hidden prompt, even with stdout redirected.
      password = process.stdin.isTTY
        ? await readHidden(`Password for ${name} (not shown): `)
        : (await readStdin()).replace(/\r?\n$/, '');
      if (!password) return refuseBrowserCommand('empty_password');
    }

    step = 'lock';
    const agentHome = path.join(homedir(), '.agent-browser');
    fs.mkdirSync(agentHome, { recursive: true, mode: 0o700 });
    // The host vault is shared. Hold the same lock across ownership checks and writes.
    const lock = path.join(agentHome, 'auth.lock');
    if (!acquireLockWithWait(lock, 2000)) throw new Error('login_lock_unavailable');
    try {
      step = 'list';
      // Keep the daemon without an action policy outside the wrapper's session namespace.
      const loginSocketDir = fs.mkdtempSync(`${socketDir}-login-`);
      const session = `login-${randomUUID()}`;
      const loginEnv = { ...env, AGENT_BROWSER_SOCKET_DIR: loginSocketDir };
      const run = async (command: string[], input?: string) => {
        const capture = command[0] === 'auth' && command[1] === 'list';
        const child = Bun.spawn([binary, '--session', session, ...command], {
          env: loginEnv, stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: capture ? 'pipe' : 'ignore', stderr: 'ignore',
        });
        const [stdout, code] = await Promise.all([child.stdout ? new Response(child.stdout).text() : '', child.exited]);
        if (code !== 0) throw new Error('login_upstream_failed');
        return stdout;
      };
      let result: { status: 'refused'; reason: string } | { status: 'saved' | 'deleted'; login: string };
      try {
        const profiles = listedLogins(await run(['auth', 'list', '--json']));
        const entry = profiles?.find(profile => profile.name === name);
        if (!profiles || (entry && 'error' in entry)) result = { status: 'refused', reason: 'name_taken' };
        else if (!save && !entry) result = { status: 'refused', reason: 'not_found' };
        else {
          step = save ? 'save' : 'delete';
          if (save) {
            await run(['auth', 'save', name, '--url', url!, '--username', username!, '--password-stdin'], password);
          } else {
            await run(['auth', 'delete', name]);
          }
          result = { status: save ? 'saved' : 'deleted', login: name };
        }
      } finally {
        try {
          await run(['close']);
        } catch (error) {
          step = 'close';
          throw error;
        } finally {
          fs.rmSync(loginSocketDir, { recursive: true, force: true });
        }
      }
      printJson(result);
      return 0;
    } finally {
      releaseLock(lock);
    }
  } catch {
    printJson({ error: `login_failed:${step}` });
    return 1;
  }
}

// takeoverReset: the viewer restoring phone width before a person takes over; it holds no claim.
interface AgentOptions { takeoverReset?: boolean; deployment?: BrowserDeployment; data?: string; browserData?: string; platform?: NodeJS.Platform; waitMs?: number; marker?: string; systemChrome?: string | null; ensureDisplay?: (dir: string) => Promise<DisplayResult> }
export async function runBrowserAgent(argv: string[], realBinary?: string, chromeAlive = persistentChromeAlive, options: AgentOptions = {}): Promise<number> {
  const dir = hermitDir();
  const projectRoot = path.dirname(dir);
  const config = readSettledConfig(dir);
  if (!config.browser.enabled) { printJson({ status: 'disabled' }); return 0; }
  const deployment = options.deployment ?? browserDeployment(dir);
  if (deployment === 'docker_host') { printJson({ error: 'docker_host_session' }); return 1; }
  const host = deployment === 'host';
  const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const loginVerb = argv[0] === 'save-login' || argv[0] === 'delete-login' ? argv[0] : undefined;
  // Help is answered before the install, login, claim and lease gates and writes nothing. Only a help
  // flag before the command or right after it counts, so typed text such as `fill @e1 -h` is not help.
  // A flag's value is not the command: the same value rules as the strip loop below.
  const isFlagValue = (arg: string, prev = '') => prev === '--session' || prev === '--task' || !!SETTING_BY_FLAG.get(prev)?.value
    || (OPTIONAL_BOOL_FLAGS.has(prev) && (arg === 'true' || arg === 'false')) || (prev === '--restore' && !GATED_VERBS.has(arg));
  const commandAt = argv.findIndex((arg, i) => !arg.startsWith('-') && !isFlagValue(arg, argv[i - 1]));
  const helpAt = argv.findIndex(isHelp);
  const help = helpAt >= 0 && (commandAt < 0 || helpAt <= commandAt + 1);
  if (help && loginVerb) { printUsage([LOGIN_USAGE[loginVerb]]); return 0; }
  if (loginVerb === 'save-login' && !config.browser.saved_logins) return refuseBrowserCommand('saved_logins_off');
  if (loginVerb && config.approvals === 'team' && !terminal) return refuseBrowserCommand('terminal_only');
  let install = host ? installedBrowser(options.data) : null;
  if (help) {
    // Upstream's own help for the command named, if any. Wrapper flags never reach it.
    const binary = realBinary ?? (host ? install?.binary : fs.existsSync(REAL_BINARY) ? REAL_BINARY : undefined);
    if (commandAt < 0 || !binary) printUsage(Object.values(LOGIN_USAGE));
    if (!binary) { console.log('agent-browser is not installed yet; its own help works after the first browser call.'); return 0; }
    return Bun.spawn([binary, ...commandAt >= 0 ? [argv[commandAt]] : [], '--help'], { env: { PATH: process.env.PATH ?? '' }, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }).exited;
  }
  // Shutdown must never download a browser or wait for an installer.
  if (host && !install && !realBinary && argv.at(-1) === 'close') {
    printJson({ status: 'closed' }); return 0;
  }
  if (host && !install && !realBinary) {
    const data = options.data ?? browserDataDir();
    const lock = path.join(data, 'install.lock');
    const installError = () => readJson(path.join(data, 'install-error.json'))?.error;
    // A killed installer leaves its lock behind; only a live holder is still downloading.
    const holder = readJson(lock);
    if (Number.isInteger(holder) && alive(holder)) { printJson({ status: 'installing' }); return 0; }
    const error = installError();
    if (error) { printJson({ error: `browser_install_failed:${error}` }); return 1; }
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, 'browser-install.ts')], { cwd: path.dirname(dir), env: process.env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true });
    child.unref();
    const deadline = Date.now() + (options.waitMs ?? 90_000);
    do {
      await Bun.sleep(100);
      install = installedBrowser(data);
      if (install || installError()) break;
    } while (Date.now() < deadline);
    if (!install) {
      const error = installError();
      printJson(error ? { error: `browser_install_failed:${error}` } : { status: 'installing' });
      return error ? 1 : 0;
    }
  }
  realBinary ??= host ? install!.binary : REAL_BINARY;
  const env = { ...process.env };
  // Only ask-gated config reaches agent-browser: no inherited switch, plugin or trust setting.
  for (const key of Object.keys(env)) if (key.startsWith('AGENT_BROWSER_')) delete env[key];
  if (config.timezone && isUsableTimeZone(config.timezone)) env.TZ = config.timezone;
  const browserData = options.browserData ?? path.dirname(browserProfile(dir, deployment));
  env.AGENT_BROWSER_ENCRYPTION_KEY = vaultKey(browserData);
  // Saved flows stay with this agent's profile: on the config volume in a container, never shared between agents.
  env.AGENT_BROWSER_FLOWS_DIR = path.join(browserData, 'flows');
  const vaultLinked = !host && linkContainerVault(browserData);
  // The browser keeps each site's own certificate: it never goes through the credential proxy.
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  const credproxy = proxyKeys.some(key => env[key]) ? readProxyInfo()?.address : undefined;
  for (const key of proxyKeys) if (credproxy && env[key] === credproxy) delete env[key];
  // Anonymous sessions keep upstream's idle backstop unless browser.options sets idleTimeout:
  // one nobody closed frees its cap slot.
  delete env.DISPLAY;
  // Chrome picks Wayland from either variable, so only the managed X display is offered.
  delete env.WAYLAND_DISPLAY;
  delete env.XDG_SESSION_TYPE;
  const index = argv.indexOf('--session');
  const equals = argv.find(arg => arg.startsWith('--session='));
  const session = index >= 0 ? argv[index + 1] : equals?.slice('--session='.length);
  if ((index >= 0 || equals) && (!session || !/^[A-Za-z0-9_-]+$/.test(session) || session === 'default')) {
    printJson({ error: 'invalid_session' });
    return 1;
  }
  const socketDir = browserSocketDir(dir);
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(socketDir, 0o700);
  env.AGENT_BROWSER_SOCKET_DIR = socketDir;
  const taskIndex = argv.indexOf('--task');
  const task = taskIndex >= 0 ? argv[taskIndex + 1] : argv.find(arg => arg.startsWith('--task='))?.slice('--task='.length);
  // Launch-policy flags cannot override the wrapper's profile, socket dir, idle policy, headed
  // mode or user agent. --task is the wrapper's own, so it never reaches the real binary.
  if (task && host && (options.platform ?? browserHostPlatform()) === 'darwin') {
    printJson({ error: 'takeover_unsupported' }); return 1;
  }
  const closingCall = argv.at(-1) === 'close';
  const unsafe = new Set(config.browser.unsafe.filter((token: unknown) => typeof token === 'string'));
  // A per-command --engine may only pick chrome or the configured engine; the signed-in browser is Chrome.
  const engineIndex = argv.indexOf('--engine');
  const engineArg: string | undefined = engineIndex >= 0 ? argv[engineIndex + 1] : argv.find(arg => arg.startsWith('--engine='))?.slice('--engine='.length);
  const requestedEngine: string = session ? engineArg ?? config.browser.engine : 'chrome';
  const allowedEngines = session ? ['chrome', config.browser.engine] : ['chrome'];
  const engineAllowed = engineArg === undefined || allowedEngines.includes(engineArg);
  if (!closingCall && !engineAllowed) {
    printJson({ error: `browser_engine_refused:${engineArg}` }); return 1;
  }
  // The approved browser.engine is the operator's opt-in to an engine that refuses Chrome flags.
  // A close skips the check, so it never hands agent-browser an engine it would refuse.
  const engine = engineAllowed ? requestedEngine : 'chrome';
  // An explicit config replaces upstream discovery, so only browser.options reaches agent-browser.
  const browserOptions: Record<string, unknown> = config.browser.options ?? {};
  const settingRefused = (setting: BrowserSetting | undefined) => !!setting && setting.verdict !== 'pass' && (setting.verdict !== 'unsafe' || !unsafe.has(setting.key));
  const refusedOption = Object.keys(browserOptions).find(key => settingRefused(SETTING_BY_KEY.get(key)));
  if (refusedOption && !closingCall) { printJson({ error: `browser_option_refused:${refusedOption}` }); return 1; }
  // agent-browser refuses to launch Firefox with flow capture, so that engine runs without it,
  // from its own file so a concurrent Chrome call never reads the Firefox options or the reverse.
  env.AGENT_BROWSER_CONFIG = path.join(socketDir, engine === 'firefox' ? 'config-firefox.json' : 'config.json');
  // default_args keeps Chrome's and Firefox's own smooth scrolling, which agent-browser turns off; browser.options can override it.
  const scrollDefault = config.browser.default_args && ['chrome', 'firefox'].includes(engine) ? { smoothScrolling: true } : {};
  const sessionOptions = { ...scrollDefault, ...engine === 'firefox' ? Object.fromEntries(Object.entries(browserOptions).filter(([key]) => key !== 'capture')) : browserOptions };
  writeFileAtomic(env.AGENT_BROWSER_CONFIG, JSON.stringify(refusedOption ? {} : sessionOptions) + '\n', 0o600);
  let chromeVersion = install?.chromeVersion;
  const marker = options.marker ?? MANAGED_BROWSER_MARKER;
  const image = host ? null : managedImageBrowser(marker);
  // On a host, browser.chrome picks an installed Google Chrome over the bundled Chrome for Testing.
  const system = host ? (options.systemChrome !== undefined ? options.systemChrome : systemChrome(dir, options.platform ?? browserHostPlatform())) : null;
  if (host && install) {
    env.AGENT_BROWSER_EXECUTABLE_PATH = system ?? install.chrome;
    if (system) chromeVersion = undefined;
  } else if (image) {
    env.AGENT_BROWSER_EXECUTABLE_PATH = image.binary;
    chromeVersion = image.chromeVersion;
  } else delete env.AGENT_BROWSER_EXECUTABLE_PATH;
  if (engine !== 'chrome') {
    delete env.AGENT_BROWSER_EXECUTABLE_PATH;
    env.AGENT_BROWSER_ENGINE = engine;
  }
  // Chrome runs browser.executable_path (a Chromium-based binary), any other engine browser.engine_path.
  const binary: string | null = engine === 'chrome' ? config.browser.executable_path : config.browser.engine_path;
  if (binary && !closingCall) {
    const found = findExecutable(binary, env.PATH ?? '');
    if (!found) { printJson({ error: `browser_executable_missing:${binary}` }); return 1; }
    env.AGENT_BROWSER_EXECUTABLE_PATH = found;
  }
  // Headed Chrome without a usable GPU blocklists WebGL unless SwiftShader is opted in; the
  // ANGLE pair skips the failing hardware GPU probes in a container, which has no GPU.
  const webglArgs = config.browser.software_webgl ? ['--enable-unsafe-swiftshader', ...host ? [] : ['--use-gl=angle', '--use-angle=swiftshader-webgl']] : [];
  const chromeArgs: string[] = config.browser.chrome_args;
  let chromeArgsRefused = false;
  for (const arg of chromeArgs) {
    // Split and trim the way agent-browser reads AGENT_BROWSER_ARGS: newlines, and commas before another `--` flag.
    const parts = typeof arg === 'string' ? arg.split(/[\r\n]|,(?=[ \t]*--)/).map(part => part.replace(/^[\s,]+|[\s,]+$/g, '')) : [];
    const flag = parts.length ? parts[0].split('=')[0] : 'not_a_string';
    const allowed = (flag === '--user-agent' && !config.browser.default_args) || (UNSAFE_CHROME_ARGS.has(flag) && unsafe.has(flag));
    const refused = parts.length !== 1 || !flag.startsWith('--') || ((REFUSED_CHROME_ARGS.has(flag) || UNSAFE_CHROME_ARGS.has(flag)) && !allowed) || (host && flag === '--no-sandbox');
    if (refused && argv.at(-1) !== 'close') { printJson({ error: `browser_arg_refused:${flag}` }); return 1; }
    if (refused) chromeArgsRefused = true;
  }
  // default_args off keeps the metadata block and the container sandbox switch, drops the rest.
  const defaultArgs = config.browser.default_args ? ['--disable-blink-features=AutomationControlled', ...webglArgs] : [];
  const baseArgs = [...host ? [] : ['--no-sandbox'], '--host-resolver-rules=MAP 169.254.* ^NOTFOUND', ...defaultArgs, ...chromeArgsRefused ? [] : chromeArgs];
  // Strip wrapper-owned flags, hold back refused ones, and find the verb: the first token that is not
  // a known flag or its value. An unlisted flag is read as taking no value.
  const args: string[] = [];
  let verb: string | undefined;
  let flagRefusal: { flag: string; unsafe?: string } | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const flag = token.startsWith('-') && token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    const inline = flag !== token;
    if (flag === '--task') { if (!inline) i++; continue; }
    // `wait <selector> --state hidden` is a wait option; the global --state <file> comes before the verb.
    const setting = flag === '--state' && verb === 'wait' ? undefined : SETTING_BY_FLAG.get(flag);
    // Optional values, as upstream reads them: a bool after these flags, and a --restore name unless
    // the next token is a command.
    const next = argv[i + 1];
    const ownValue = !inline && (OPTIONAL_BOOL_FLAGS.has(flag) ? next === 'true' || next === 'false'
      : flag === '--restore' ? next !== undefined && !next.startsWith('-') && !GATED_VERBS.has(next)
      : !!setting?.value);
    const refused = setting?.verdict !== 'strip' && settingRefused(setting);
    if (refused) flagRefusal ??= { flag, ...setting?.verdict === 'unsafe' ? { unsafe: setting.key } : {} };
    if (refused || setting?.verdict === 'strip') {
      if (ownValue) i++;
      continue;
    }
    args.push(token);
    if (ownValue || (flag === '--session' && !inline)) { if (i + 1 < argv.length) args.push(argv[++i]); }
    else if (verb === undefined && !token.startsWith('-')) verb = token;
  }
  if (verb === 'save-login' || verb === 'delete-login') {
    if (!loginVerb || session || taskIndex >= 0 || argv.some(arg => arg.startsWith('--task='))) {
      printJson({ error: 'login_failed:arguments' });
      return 1;
    }
    if (verb === 'save-login' && !host && !vaultLinked) return refuseBrowserCommand('vault_not_linked');
    return changeLogin(verb, argv.slice(1), realBinary, env, socketDir);
  }
  // connect attaches like --cdp; doctor --fix reinstalls Chrome and purges state the wrapper manages.
  if (verb === 'connect' && !unsafe.has('cdp')) flagRefusal ??= { flag: 'connect', unsafe: 'cdp' };
  // poppy join runs its --authorizer shell command outside the wrapper's permission rules, so it needs the
  // operator's `poppy` token. Checked even on a closing call, and on the flag itself in case a flag value
  // the wrapper misreads hides the verb.
  if (!unsafe.has('poppy') && (verb === 'poppy' || argv.some(arg => arg === '--authorizer' || arg.startsWith('--authorizer=')))) {
    printJson({ error: 'browser_flag_refused:poppy', unsafe: 'poppy' }); return 1;
  }
  if (verb === 'doctor') flagRefusal ??= !session ? { flag: 'doctor' } : argv.some(arg => arg === '--fix' || arg.startsWith('--fix=')) ? { flag: '--fix' } : undefined;
  // A close drops refused flags instead, so it never leaves a browser running.
  if (flagRefusal && !closingCall) { printJson({ error: `browser_flag_refused:${flagRefusal.flag}`, ...flagRefusal.unsafe ? { unsafe: flagRefusal.unsafe } : {} }); return 1; }
  const deny = ['auth_save', 'auth_delete', 'credentials_set', 'credentials_delete', ...unsafe.has('state') ? [] : ['state_load']];
  if (!config.browser.saved_logins) deny.push('auth_login');
  env.AGENT_BROWSER_ACTION_POLICY = path.join(socketDir, 'policy.json');
  writeFileAtomic(env.AGENT_BROWSER_ACTION_POLICY, JSON.stringify({ default: 'allow', deny }) + '\n', 0o600);
  // These start no browser daemon, so they take no claim and no session slot.
  const operand = verb === undefined ? undefined : args[args.indexOf(verb) + 1];
  if (verb === 'skills' || (verb === 'session' && ['list', 'id'].includes(operand ?? ''))) {
    return Bun.spawn([realBinary, ...args], { env, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }).exited;
  }
  let storeRequest: StoreRequest | undefined;
  if (verb === 'store-copied') {
    if (session) return refuseBrowserCommand('persistent_only');
    const command = args.slice(args.indexOf(verb));
    const [, name, file] = command;
    if (name === '--cancel' && command.length === 2) storeRequest = 'cancel';
    else if (!name || !/^[A-Z_][A-Z0-9_]*$/.test(name)) storeRequest = 'bad_name';
    else {
      const destination = file && command.length === 3 ? privateEnvPath(projectRoot, file) : null;
      storeRequest = destination ? { name, file: destination } : 'bad_destination';
    }
  }
  const closing = verb === 'close';
  // Every token: navigation has aliases, URLs may be schemeless and a session may be named open.
  for (const arg of storeRequest ? [] : args) {
    try {
      const hostname = new URL(arg.includes('://') ? arg : `https://${arg}`).hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
      if (['169.254.169.254', 'metadata.google.internal', 'metadata.goog', '100.100.100.200', 'fd00:ec2::254'].includes(hostname)) {
        printJson({ error: 'metadata_url_refused' }); return 1;
      }
    } catch {}
  }
  let epoch: number | undefined;
  let pending: PendingStore | undefined;
  const leaseOptions = { chromeAlive: () => chromeAlive(dir) };
  const inspect = () => browserLease('inspect', undefined, dir, Date.now(), leaseOptions);
  if (session) {
    // A custom binary does not match the pinned Chrome's user agent.
    const matchUserAgent = config.browser.default_args && !binary && browserOptions.userAgent === undefined;
    const userAgent = matchUserAgent ? browserUserAgent(chromeVersion ?? (system ? chromeBinaryVersion(system) : undefined), host ? (options.platform ?? browserHostPlatform()) : 'linux') : undefined;
    // Chrome's own flag, not AGENT_BROWSER_USER_AGENT: the CDP override empties Sec-CH-UA.
    // Other engines refuse Chrome flags outright, so they launch without any.
    if (engine === 'chrome') env.AGENT_BROWSER_ARGS = [...baseArgs, ...userAgent ? [`--user-agent=${userAgent}`] : []].join('\n');
    if (!sessionAdmission(socketDir, session)) {
      printJson({ error: 'session_cap' });
      return 1;
    }
  } else {
    // A task whose claim expired must not drive the page the next holder opened.
    const before = inspect();
    epoch = before.epoch;
    pending = before.pending_store;
    if (before.human) { printJson({ error: 'human_has_control' }); return 1; }
    // The idle close is ending Chrome; a reset now could start it again.
    if (options.takeoverReset && before.holder === IDLE_CLOSE_HOLDER) { printJson({ error: 'browser_closing' }); return 1; }
    if (!options.takeoverReset) {
      const renewed = browserLease('renew', task, dir, Date.now(), leaseOptions);
      if (renewed.status === 'human') { printJson({ error: 'human_has_control' }); return 1; }
      if (renewed.status !== 'claimed') {
        printJson({ error: 'browser_not_claimed', ...(renewed.holder ? { holder: renewed.holder } : {}) });
        return 1;
      }
    }
    if (pending && pending.task === task && !storeRequest && !closing) return refuseBrowserCommand('store_pending');
    if (argv.at(-1) !== 'close') {
      const display = await (options.ensureDisplay ?? (target => ensureDisplay(target, { deployment, marker: options.marker })))(dir);
      if ('blocker' in display) {
        const detail = host
          ? 'Run hermitd run browser-host for the always-on tmux display.'
          : 'Managed browser display unavailable: run `hermitd update` on the Docker host.';
        printJson({ error: 'browser_display_missing', reason: display.blocker, detail }); return 1;
      }
      env.DISPLAY = display.display;
    }
    env.AGENT_BROWSER_IDLE_TIMEOUT_MS = '0';
    env.AGENT_BROWSER_HEADED = '1';
    env.AGENT_BROWSER_PROFILE = browserProfile(dir, deployment);
    env.AGENT_BROWSER_ARGS = [...baseArgs, '--window-size=500,1082', '--window-position=0,0'].join('\n');
  }
  // The takeover reset only resizes the page; a pending store belongs to the task that holds it.
  if (!session && !options.takeoverReset && (storeRequest || pending)) {
    const lock = path.join(socketDir, 'store.lock');
    if (!acquireLockWithWait(lock, 2000)) {
      printJson({ error: 'store_failed:lock' });
      return 1;
    }
    try {
      const checkClaim = () => {
        const lease = inspect();
        if (lease.epoch !== epoch || lease.human || lease.holder !== task) throw new Error('stale_store');
        return lease;
      };
      const run: StoreCommand = async (_step, command) => {
        checkClaim();
        const readValue = command[0] === '--json';
        const child = Bun.spawn([realBinary, ...command], { env, stdin: 'ignore', stdout: readValue ? 'pipe' : 'ignore', stderr: 'ignore' });
        const [output, code] = await Promise.all([child.stdout ? new Response(child.stdout).text() : '', child.exited]);
        checkClaim();
        if (code !== 0) throw new Error('upstream_failed');
        return output;
      };
      const update = (store?: Omit<PendingStore, 'task' | 'handed_back'>) => {
        const result = browserLease(store ? 'prepare-store' : 'clear-store', task, dir, Date.now(), { ...leaseOptions, epoch, store });
        if (result.status !== 'updated') throw new Error('stale_store');
      };
      pending = checkClaim().pending_store;
      if (pending && (pending.task !== task || closing)) {
        await cleanStore(run, pending.placeholder).catch(() => {});
        update();
        pending = undefined;
      }
      if (storeRequest) return await storeCopied(storeRequest, pending, projectRoot, run, update);
      if (pending) return refuseBrowserCommand('store_pending');
    } catch {
      printJson({ error: 'store_failed:lease' });
      return 1;
    } finally {
      releaseLock(lock);
    }
  }
  // `close`, the idle close included, starts the next browser without upstream's remembered viewport.
  const viewport = /^([1-9]\d{2,3})x([1-9]\d{2,3})$/.exec(config.browser.viewport ?? '');
  if (viewport && verb !== undefined && !session && !options.takeoverReset && !closing && !(verb === 'set' && ['viewport', 'device'].includes(operand ?? ''))) {
    const daemon = readJson(path.join(socketDir, 'default.pid'));
    if (!fs.existsSync(viewportOverrideMarker(dir)) || !(Number.isInteger(daemon) && alive(daemon))) {
      // The resize may start the daemon, so it carries the command's launch flags.
      const resize = Bun.spawn([realBinary, ...args.slice(0, args.indexOf(verb)), 'set', 'viewport', viewport[1], viewport[2]], { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
      if (await resize.exited === 0) fs.writeFileSync(viewportOverrideMarker(dir), '');
    }
  }
  try {
    const child = Bun.spawn([realBinary, ...args], { env, stdin: 'inherit', stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).arrayBuffer(), new Response(child.stderr).arrayBuffer(), child.exited,
    ]);
    // A restart drops the override; a wider layout would be clipped in the phone-width takeover.
    if (!session && !options.takeoverReset && code === 0) {
      if (closing) fs.rmSync(viewportOverrideMarker(dir), { force: true });
      else if (verb === 'set' && ['viewport', 'device'].includes(operand ?? '')) fs.writeFileSync(viewportOverrideMarker(dir), '');
    }
    if (host && new TextDecoder().decode(stderr).includes('No usable sandbox')) {
      printJson({ error: 'browser_sandbox_blocked', detail: 'Run hermitd run browser-host. For Claude Code /sandbox set sandbox.excludedCommands to include: bun */scripts/browser-agent.ts * and .hermit/bin/hermitd-run browser-agent *' }); return 1;
    }
    const after = session ? null : inspect();
    if (after && (after.epoch !== epoch || after.human)) { printJson({ error: 'human_has_control' }); return 1; }
    if (after?.pending_store) return refuseBrowserCommand('store_pending');
    // agent-browser keeps only a flow's last good run, so each failed one is recorded for the audit.
    // After the sandbox and takeover checks: those failures are not the flow's.
    if (verb === 'flow' && operand === 'run' && code !== 0) {
      const decode = (buffer: ArrayBuffer) => new TextDecoder().decode(buffer);
      recordFlowFailure(dir, args[args.indexOf(verb) + 2], path.join(browserData, 'flows'), decode(stdout), decode(stderr));
    }
    // Not Bun.write: on a file it writes from offset 0, so an empty write erases output already
    // there and a large one pads with NUL bytes. Claude Code's Bash tool collects output in a file.
    writeAll(1, new Uint8Array(stdout));
    writeAll(2, new Uint8Array(stderr));
    return code;
  } finally {
    // A reservation left behind ends with this pid; it must not replace the child's exit code.
    if (session) try { sessionAdmission(socketDir, session, true); } catch {}
  }
}

if (import.meta.main) {
  try { process.exitCode = await runBrowserAgent(process.argv.slice(2)); }
  catch (error) { failJson(error); }
}
