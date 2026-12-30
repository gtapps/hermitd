#!/usr/bin/env bun
import { newerSnapshot, behindMessage } from './lib/approval';
import { composeFiles } from './lib/compose-files';
import fs from 'node:fs';
import path from 'node:path';
import { isContainer } from './lib/container';
import { hasController, linkHost, linkReach, linkRoute } from './lib/browser-link';
import { isHelp, readJson } from './lib/cli';
import { commitPin } from './lib/script-pins';
import { watchKey, watchText } from './lib/watch-text';
import { readSettledConfig } from './lib/config-read';
import { GOOGLE_CHROME_KEY_URL, GOOGLE_CHROME_KEYRING, GOOGLE_CHROME_LIST, googleChromeAptLine } from './lib/browser-pins';
import { APPARMOR_PROFILE_FILE, BROWSER_PACKAGE_COMMANDS, appArmorProfileMissing, expectedAppArmorProfile, systemChromePath, browserDataDir, browserDeployment, browserHostPlatform, browserImageProbe, browserRuntimeMode, installedBrowser } from './lib/browser-runtime';
import { installBrowser } from './browser-install';
import { maybeStartBrowserDisplay } from './browser-display';
import os from 'node:os';

interface HostOptions {
  container?: () => boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  log?: (line: string) => void;
  verifyWaitMs?: number;
  platform?: NodeJS.Platform;
  data?: string;
  which?: (name: string) => string | null;
  install?: typeof installBrowser;
  capture?: (args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>;
  interactive?: (args: string[], options?: { env?: NodeJS.ProcessEnv; input?: string }) => Promise<number>;
  restriction?: () => string;
  profileFile?: string;
  distroProfile?: () => boolean;
  startDisplay?: typeof maybeStartBrowserDisplay;
  /** Finds an installed Google Chrome; `systemChromePath` by default. */
  findChrome?: () => string | null;
  /** Asks the operator at the terminal: true or false, or null when nobody can answer. */
  ask?: (question: string) => boolean | null;
  arch?: string;
  /** Set up Tailscale too when takeover links are already on. */
  tailscale?: boolean;
}

const onPath = (name: string) => Bun.which(name, { PATH: process.env.PATH });
const NO_ADMINS = 'Browser host setup finished. Phone takeover is off: no route configured. Choose one with /hermitd:browser setup, then rerun hermitd run browser-host.';
const HANDBACK_MONITOR = { id: 'browser-handback', description: 'Browser control handed back', class: 'stream', enabled: true, command: '.hermit/bin/hermitd-run browser events' };
export function tailscaleCLI(): string {
  const found = onPath('tailscale');
  if (found) return found;
  const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  try { fs.accessSync(app, fs.constants.X_OK); return app; } catch {}
  const windows = onPath('tailscale.exe');
  if (windows) return windows;
  throw new Error('Tailscale CLI missing. Install Tailscale and enable its CLI integration on the host.');
}

/** This machine's Tailscale DNS name from `tailscale status --json`. */
function serveHost(status: any): string | undefined {
  return status?.Self?.DNSName?.replace(/\.$/, '') || undefined;
}

/** Tailscale Serve proxies https://<host>:<port>/ to the loopback viewer. */
function serveRouteConfigured(routes: any, host: string, port: number): boolean {
  return routes?.TCP?.[String(port)]?.HTTPS === true && routes?.Web?.[`${host}:${port}`]?.Handlers?.['/']?.Proxy === `http://127.0.0.1:${port}`;
}

type DriftRun = (args: string[]) => { exitCode: number | null; stdout: Uint8Array };

/** Read-only check that phone sign-in links still reach this host: null when they do or
 *  when phone sign-in was never set up here, else what is wrong, in words. */
export function browserHostDrift(browser: { host?: string | null; port?: number | null },
  run: DriftRun = args => Bun.spawnSync(args, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 5000 })): string | null {
  if (!browser.host || !browser.port) return null;
  let cli: string;
  try { cli = tailscaleCLI(); } catch { return 'phone sign-in is set up but the Tailscale CLI is missing on this host'; }
  const read = (args: string[]) => {
    const result = run([cli, ...args]);
    if (result.exitCode !== 0) throw new Error(`tailscale ${args[0]} failed`);
    return JSON.parse(new TextDecoder().decode(result.stdout));
  };
  let host: string | undefined;
  let routes: any;
  // An unreadable status (Tailscale down, or a sandboxed Bash call) proves nothing about drift.
  try {
    host = serveHost(read(['status', '--json']));
    if (!host) throw new Error('no DNS name');
    routes = read(['serve', 'status', '--json']);
  } catch { return null; }
  if (host !== browser.host) return `phone sign-in links point at ${browser.host}, but this host is ${host}`;
  return serveRouteConfigured(routes, host, browser.port) ? null : `Tailscale Serve has no route for viewer port ${browser.port} on this host`;
}

export async function installHostPrerequisites(project: string, options: HostOptions = {}): Promise<void> {
  const platform = options.platform ?? browserHostPlatform();
  const log = options.log ?? console.log;
  const which = options.which ?? onPath;
  const interactive = options.interactive ?? (async (args, extra) => {
    const child = Bun.spawn(args, { cwd: project, env: extra?.env ?? process.env, stdin: extra?.input === undefined ? 'inherit' : new Blob([extra.input]), stdout: 'inherit', stderr: 'inherit' });
    return child.exited;
  });
  const capture = options.capture ?? (async args => {
    const child = Bun.spawn(args, { cwd: project, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  });
  const run = async (args: string[], extra?: { env?: NodeJS.ProcessEnv; input?: string }) => {
    if (await interactive(args, extra)) throw new Error(`browser_host_command_failed:${args.join(' ')}`);
  };
  const privileged = async (args: string[], input?: string) => {
    if (!which('sudo')) {
      log(`Run as an administrator: ${args.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')}`);
      if (input) log(input);
      throw new Error('sudo_missing: install sudo or run the printed commands as an administrator, then rerun hermitd run browser-host');
    }
    await run(['sudo', ...args], { input });
  };
  if (platform === 'linux' && BROWSER_PACKAGE_COMMANDS.some(name => !which(name))) {
    if (which('apt-get')) {
      await privileged(['apt-get', 'update']);
      await privileged(['apt-get', 'install', '-y', 'tigervnc-standalone-server', 'openbox']);
    } else if (which('dnf')) await privileged(['dnf', 'install', '-y', 'tigervnc-server', 'openbox']);
    else if (which('pacman')) await privileged(['pacman', '-S', '--needed', '--noconfirm', 'tigervnc', 'openbox']);
    else throw new Error('package_manager_unsupported: install Xvnc and openbox, then rerun hermitd run browser-host');
  }
  if (platform === 'linux' && !which('xrandr')) {
    const install = which('apt-get') ? ['apt-get', 'install', '-y', 'x11-xserver-utils']
      : which('dnf') ? ['dnf', 'install', '-y', '/usr/bin/xrandr']
      : which('pacman') ? ['pacman', '-S', '--needed', '--noconfirm', 'xorg-xrandr'] : null;
    try {
      if (!install || !which('sudo') || await interactive(['sudo', ...install])) throw new Error();
    } catch { log('For display switching, install xrandr' + (install ? ' with sudo ' + install.join(' ') : ' using your package manager') + '.'); }
  }
  const dir = path.join(project, '.hermit');
  const config = readSettledConfig(dir);
  const findChrome = options.findChrome ?? (() => systemChromePath(platform));
  let system = config.browser.chrome === 'chrome' ? findChrome() : null;
  // Asked once, at the terminal: a no is saved as browser.chrome, so it is not asked again.
  if (platform === 'linux' && !system && config.browser.chrome === 'chrome' && !config.browser.executable_path && which('apt-get')) {
    const arch = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[options.arch ?? process.arch];
    const ask = options.ask ?? (question => process.stdin.isTTY ? /^y(es)?$/i.test(prompt(question)?.trim() ?? '') : null);
    const answer = arch ? ask("Install stable Google Chrome from Google's signed apt repository for the agent's browser? Sites with bot checks accept it, unlike Chrome for Testing (research preview). [y/N]") : null;
    if (answer === null) log("No Google Chrome on this host, so the agent's browser uses Chrome for Testing. Rerun hermitd run browser-host in a terminal to install Google Chrome, or set browser.chrome to chrome-for-testing with /hermitd:hermit-settings browser-chrome.");
    else if (answer) {
      const key = await (options.fetch ?? fetch)(GOOGLE_CHROME_KEY_URL, { signal: AbortSignal.timeout(60_000) });
      if (!key.ok) throw new Error(`download_failed:google_chrome_key:HTTP ${key.status}`);
      await privileged(['install', '-D', '-m', '0644', '/dev/stdin', GOOGLE_CHROME_KEYRING], await key.text());
      await privileged(['tee', GOOGLE_CHROME_LIST], googleChromeAptLine(arch!) + '\n');
      await privileged(['apt-get', 'update']);
      await privileged(['apt-get', 'install', '-y', 'google-chrome-stable']);
      system = findChrome();
      if (!system) throw new Error('google_chrome_missing: google-chrome-stable installed but /opt/google/chrome/chrome was not found');
    } else {
      const saved = await capture([process.execPath, path.join(import.meta.dir, 'settings-edit.ts'), path.join(dir, 'config.json'), 'set', 'browser.chrome', '"chrome-for-testing"']);
      if (saved.code) throw new Error(`settings_edit_failed:${saved.stderr.trim() || saved.stdout.trim()}`);
      log("Kept Chrome for Testing and saved browser.chrome as chrome-for-testing. Change it with /hermitd:hermit-settings browser-chrome.");
    }
  }
  const data = options.data ?? browserDataDir();
  const installed = await (options.install ?? installBrowser)({ data });
  if ('error' in installed) throw new Error(`browser_install_failed:${installed.error}`);
  const browser = installedBrowser(data);
  if (!browser) throw new Error('browser_installing: rerun hermitd run browser-host after installation finishes');
  if (platform !== 'linux') return;
  const missingLibraries = async () => {
    const result = await capture(['ldd', system ?? browser.chrome]);
    const output = result.stdout + result.stderr;
    if (result.code && !output.includes('not found')) throw new Error(`ldd_failed:${output.trim()}`);
    return output.split('\n').filter(line => line.includes('not found')).join('\n');
  };
  let missing = await missingLibraries();
  if (missing) {
    if (which('pacman')) { log(missing); throw new Error('chrome_libraries_missing: install the libraries reported by ldd, then rerun hermitd run browser-host'); }
    if (!which('sudo')) {
      log(`${browser.binary} install --with-deps (with a throwaway HOME)`);
      throw new Error('sudo_missing: install sudo before installing Chrome libraries');
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-browser-deps-'));
    try { await run([browser.binary, 'install', '--with-deps'], { env: { ...process.env, HOME: home } }); }
    finally { fs.rmSync(home, { recursive: true }); }
    missing = await missingLibraries();
    if (missing) throw new Error(`chrome_libraries_missing:${missing}`);
  }
  const appArmor = { ...options, systemChrome: system };
  if (appArmorProfileMissing(data, appArmor)) {
    await privileged(['tee', options.profileFile ?? APPARMOR_PROFILE_FILE], expectedAppArmorProfile(data, appArmor));
    await privileged(['systemctl', 'reload', 'apparmor']);
  }
}

export async function setupBrowserHost(project = process.cwd(), options: HostOptions = {}) {
  if ((options.container ?? isContainer)()) throw new Error('Run hermitd run browser-host on the host, outside the container.');
  const log = options.log ?? console.log;
  const run = async (args: string[], input?: unknown) => {
    const child = Bun.spawn(args, { cwd: project, env: process.env, stdin: input === undefined ? 'ignore' : new Blob([JSON.stringify(input)]), stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  };
  const required = async (args: string[], input?: unknown) => {
    const result = await run(args, input);
    if (result.code) throw new Error(`${path.basename(args[0])} failed: ${result.stderr.trim() || result.stdout.trim()}`);
    return result.stdout;
  };
  const dir = path.join(project, '.hermit');
  const config = readSettledConfig(dir);
  if (!config.browser.enabled) throw new Error('Managed browser is off. Enable browser.enabled through /hermitd:hermit-settings.');
  const deployment = browserDeployment(dir, false);
  const takeover = linkRoute(config.browser) || config.browser.port || options.tailscale || hasController(dir, true);
  const startDisplay = () => (options.startDisplay ?? maybeStartBrowserDisplay)(browserRuntimeMode(dir), dir);
  if (deployment === 'host' && (options.platform ?? browserHostPlatform()) === 'darwin' && takeover) throw new Error('takeover_unsupported: use Claude in Chrome on macOS');
  if (deployment === 'host') {
    await installHostPrerequisites(project, options);
    if (!takeover) { startDisplay(); log(NO_ADMINS); return { status: 'ready' }; }
    if (browserRuntimeMode(dir) !== 'tmux') throw new Error('takeover_needs_tmux: phone takeover runs only for always-on tmux hermits. Start the hermit with hermitd start, then rerun hermitd run browser-host.');
  }
  if (deployment === 'docker_host') {
    const version = (await required(['docker', 'version', '--format', '{{.Server.Version}}'])).trim();
    if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version) || Number(version.split('.')[0]) < 28) throw new Error('Docker server 28.0.0 or newer is required for safe localhost publishing.');
    const marker = await run(browserImageProbe(path.join(project, 'docker-compose.hermit.yml')));
    if (marker.code) {
      throw new Error('Managed browser missing from the image: run hermitd update to rebuild');
    }
  }
  const containerDisplay = async (verb: 'ensure' | 'status') => {
    const args = ['docker', 'compose', ...composeFiles(project)];
    args.push('exec', '-T', 'hermit', '.hermit/bin/hermitd-run', 'browser-display', verb);
    return JSON.parse(await required(args));
  };
  const ensureDockerDisplay = async () => {
    const result = await containerDisplay('ensure');
    if (result.status === 'blocked') throw new Error(`Browser display unavailable: ${result.reason}; run hermitd update on the Docker host.`);
  };
  if (!takeover) {
    if (deployment === 'docker_host') await ensureDockerDisplay();
    log(NO_ADMINS);
    return { status: 'ready' };
  }
  const script = (name: string) => path.join(import.meta.dir, name + '.ts');
  const set = (key: string, value: unknown) => required([process.execPath, script('settings-edit'), path.join(dir, 'config.json'), 'set', key, JSON.stringify(value)]);
  const refuseNewerSnapshot = () => {
    const newer = newerSnapshot(project);
    if (newer) throw new Error(behindMessage(newer, project));
  };
  const freePort = (from: number, used: (candidate: number) => unknown = () => false) => {
    for (let candidate = from; candidate <= 65535; candidate++) {
      if (used(candidate)) continue;
      try {
        const listener = Bun.listen({ hostname: '127.0.0.1', port: candidate, socket: { data() {} } });
        listener.stop(true); return candidate;
      } catch (error: any) { if (error.code !== 'EADDRINUSE') throw error; }
    }
    throw new Error('No free loopback viewer port.');
  };
  const registerHandback = async () => {
    // Re-read the file: the settled snapshot predates the recreate and settles a malformed array to [].
    const monitors = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).monitors ?? [];
    if (!Array.isArray(monitors)) throw new Error('monitors in .hermit/config.json is not an array; fix it, then rerun hermitd run browser-host.');
    const index = monitors.findIndex((entry: any) => entry?.id === HANDBACK_MONITOR.id);
    const entry = { ...monitors[index], ...HANDBACK_MONITOR };
    if (index >= 0 && Bun.deepEquals(monitors[index], entry)) return;
    // Its text ships with hermitd, so no review reads it.
    commitPin(dir, watchKey(entry.id), watchText(dir, entry.command), 'watch');
    await set('monitors', index >= 0 ? monitors.map((current: any, i: number) => i === index ? entry : current) : [...monitors, entry]);
  };
  /** Publishes one container port on the host's loopback and recreates the container. */
  const publish = async (target: number, published: number) => {
    const security = config.docker.security;
    if (security?.network?.enabled === true) {
      const ports = security.network.publish_ports ?? [];
      const mapping = { target, published: String(published), host_ip: '127.0.0.1', protocol: 'tcp' };
      if (!ports.some((entry: any) => Number(entry.target) === target && String(entry.published) === String(published) && entry.host_ip === '127.0.0.1' && (entry.protocol ?? 'tcp') === 'tcp')) ports.push(mapping);
      await set('docker.security.network.publish_ports', ports);
      security.network.publish_ports = ports;
      await required([process.execPath, script('render-security-overlay'), 'render', project]);
    } else {
      const rendered = JSON.parse(await required([process.execPath, script('render-docker-templates'), project]));
      if (rendered.status === 'skipped') throw new Error(rendered.reason === 'not_converted'
        ? 'The image still builds from the project folder. Run hermitd setup docker-customize, then ask for Convert.'
        : 'Docker files use a newer renderer; update the host plugin.');
    }
    log('Recreating the hermit container to enable the viewer; the image will not be rebuilt.');
    const recreate = ['bash', path.join(import.meta.dir, 'hermitd-docker.sh'), 'up', '--force-recreate', '--no-build'];
    const status = await (options.interactive?.(recreate) ?? Bun.spawn(recreate, {
      cwd: project, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
    }).exited);
    if (status !== 0) throw new Error(`hermitd-docker up failed (exit ${status})`);
  };
  /** Opens the port behind browser.link_url and says where to point the address. It never opens the address itself. */
  async function setupLinkAddress(): Promise<void> {
    const host = linkHost(config.browser.link_url);
    if (!host) throw new Error('browser.link_url must be https://<name> with no path.');
    let route = '';
    if (host.endsWith('.ts.net') || host.includes('.ts.net:')) route = await funnelCommand(host);
    const docker = deployment === 'docker_host';
    const port: number = config.browser.link_port ?? freePort(6180, candidate => candidate === config.browser.port);
    const local = `http://127.0.0.1:${port}`;
    const probe = () => readJson(path.join(dir, 'state/browser-display.json'))?.linkProbe;
    const ready = async (waitMs: number) => {
      const deadline = Date.now() + waitMs;
      while (true) {
        if (probe() && await linkReach(local, probe(), options.fetch) === 'ready') return true;
        if (Date.now() >= deadline) return false;
        await Bun.sleep(1000);
      }
    };
    if (config.browser.link_port !== port) {
      if (docker) refuseNewerSnapshot();
      await set('browser.link_port', port);
      config.browser.link_port = port;
    }
    if (!docker) startDisplay();
    if (docker && !await ready(0)) {
      refuseNewerSnapshot();
      await publish(port, port);
      await ensureDockerDisplay();
    }
    if (!await ready(options.verifyWaitMs ?? 180_000)) throw new Error(`The takeover link port ${port} does not answer on this host.`);
    if (await linkReach(`https://${host}`, probe(), options.fetch) === 'ready') { log(`Takeover link address ready: https://${host} reaches this agent.`); return; }
    log(`Takeover link port ready. Point https://${host} at ${local}, keeping the original Host header and WebSockets, then check it with hermitd doctor.`);
    if (route) log(`To open it with Tailscale Funnel, run: ${route} ${local}`);
  }
  /** The Funnel command for this machine's own name, refusing a port that already serves something else. */
  async function funnelCommand(host: string): Promise<string> {
    const cli = tailscaleCLI();
    const { hostname, port } = new URL(`https://${host}`);
    const own = serveHost(JSON.parse(await required([cli, 'status', '--json'])));
    if (own !== hostname) throw new Error(`browser.link_url names ${hostname}, but this host is ${own ?? 'not connected to Tailscale'}.`);
    const publicPort = port || '443';
    if (!['443', '8443', '10000'].includes(publicPort)) throw new Error('Tailscale Funnel offers only ports 443, 8443 and 10000.');
    const routes = JSON.parse(await required([cli, 'serve', 'status', '--json']));
    const target = routes.Web?.[`${hostname}:${publicPort}`]?.Handlers?.['/']?.Proxy;
    if ((target || routes.TCP?.[publicPort]) && target !== `http://127.0.0.1:${config.browser.link_port}`) {
      throw new Error(`Tailscale port ${publicPort} already has another route; it was left unchanged. Use another Funnel port (443, 8443 or 10000) in browser.link_url.`);
    }
    return `tailscale funnel --bg --https=${publicPort}`;
  }
  const links = linkRoute(config.browser);
  if (links === 'address') await setupLinkAddress();
  if (links && !config.browser.port && !options.tailscale) {
    if (deployment === 'docker_host') await ensureDockerDisplay(); else startDisplay();
    await registerHandback();
    log('Takeover links are on and the handback monitor is registered. Tailscale was not set up; add it with hermitd run browser-host tailscale.');
    return { status: 'ready' };
  }
  const tailscale = tailscaleCLI();
  const status = JSON.parse(await required([tailscale, 'status', '--json']));
  const host = serveHost(status);
  if (!host) throw new Error('Tailscale is not connected or has no DNS name.');
  const routes = JSON.parse(await required([tailscale, 'serve', 'status', '--json']));
  let port = config.browser.port ?? undefined;
  const usedRoute = (candidate: number) => routes.Web?.[`${host}:${candidate}`] || routes.TCP?.[String(candidate)];
  if (port === undefined) port = freePort(6080, usedRoute);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid browser.port.');
  const target = `http://127.0.0.1:${port}`;
  const configured = serveRouteConfigured(routes, host, port);
  if (usedRoute(port) && !configured) throw new Error(`Tailscale port ${port} already has another route; it was left unchanged.`);
  const verifyRoute = async () => {
    // A recreated container answers only once its entrypoint reaches the viewer.
    const deadline = Date.now() + (options.verifyWaitMs ?? 180_000);
    while (true) {
      try {
        const response = await (options.fetch ?? fetch)(target, { signal: AbortSignal.timeout(5000), redirect: 'error' });
        const body = await response.json() as { error?: unknown };
        if (response.status === 403 && body?.error === 'browser_identity_refused'
          && (deployment !== 'docker_host' || (await containerDisplay('status')).display === 'up')) return;
      } catch {}
      if (Date.now() >= deadline) break;
      await Bun.sleep(2000);
    }
    throw new Error(config.docker.network_mode === 'host'
      ? 'Viewer loopback route failed. Docker Desktop host networking with loopback binding is unverified; setup is not verified.'
      : 'Viewer loopback route failed: expected browser_identity_refused without a Tailscale login header.');
  };
  const ready = `Browser viewer ready: https://${host}:${port}/ (handback monitor registered)`;
  if (deployment === 'docker_host' && (!configured || config.browser.port !== port)) refuseNewerSnapshot();
  if (config.browser.port !== port) await set('browser.port', port);
  if (config.browser.host !== host) await set('browser.host', host);
  if (configured && config.browser.port === port) {
    if (deployment === 'docker_host') await ensureDockerDisplay();
    else startDisplay();
    await verifyRoute();
    await registerHandback();
    log(ready);
    return { status: 'ready', host, port };
  }
  if (deployment === 'docker_host') await publish(6080, port);
  else startDisplay();
  if (!configured) {
    const serveArgs = ['serve', '--bg', '--https', String(port), target];
    const serve = await run([tailscale, ...serveArgs]);
    if (serve.code) {
      const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
      log(`Tailscale Serve denied. Run on the host: sudo ${[tailscale, ...serveArgs].map(quote).join(' ')}`);
      throw new Error('Tailscale Serve failed; existing routes were left in place.');
    }
  }
  if (deployment === 'docker_host') await ensureDockerDisplay();
  await verifyRoute();
  await registerHandback();
  log(ready);
  return { status: 'ready', host, port };
}

const USAGE = 'Usage: hermitd run browser-host [tailscale]\n  Host terminal, as the operator. Installs the host browser prerequisites, starts the display, sets up phone sign-in\n  and registers the browser-handback monitor. With takeover links on, it opens the port behind browser.link_url and\n  sets up Tailscale only when that is already in use or named. Rerun it after changing browser.link_url.';

if (import.meta.main) {
  // Help returns before any install, Tailscale or container step.
  if (process.argv.slice(2).some(isHelp)) {
    console.log(USAGE);
    process.exit(0);
  }
  try {
    if (process.getuid?.() === 0) throw new Error('Run as the operator; only package and AppArmor commands use sudo.');
    const args = process.argv.slice(2);
    if (args.length && (args.length > 1 || args[0] !== 'tailscale')) throw new Error(USAGE);
    await setupBrowserHost(process.cwd(), { tailscale: args[0] === 'tailscale' });
  }
  catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
