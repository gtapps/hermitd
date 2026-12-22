import { composeFiles } from './compose-files';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hermitDir } from './cc-compat';
import { isContainer } from './container';
import { readSettledConfig } from './config-read';
import { isDockerProject, marketplace, registryDir } from './host-registry';
import { readJson } from './cli';
import { CFT_BINARY, CHROME_BINARY, MAC_CHROME_APP } from './browser-pins';

export type BrowserDeployment = 'container' | 'docker_host' | 'host';
export function browserRuntimeMode(dir = hermitDir()): string {
  return readJson(path.join(dir, 'state/runtime.json'))?.runtime_mode ?? '';
}
export function browserDeployment(dir = hermitDir(), container = isContainer(), root?: string): BrowserDeployment {
  if (container) return 'container';
  return isDockerProject(path.dirname(dir), root) ? 'docker_host' : 'host';
}
export function browserDataDir(root = path.resolve(import.meta.dir, '../..')): string {
  const mp = marketplace(root);
  return path.join(mp ? registryDir(mp) : path.join(path.dirname(registryDir('inline')), 'hermitd-inline'), 'browser');
}
export function browserProfile(dir = hermitDir(), deployment = browserDeployment(dir)): string {
  return deployment === 'host' ? path.join(fs.realpathSync(path.dirname(dir)), '.claude.local/browser/profile') : '/home/claude/.claude/browser/profile';
}
// Runtime sockets must not be shared with other hermits on the fleet mesh.
export function browserSocketDir(dir: string): string {
  return `/tmp/hermit-browser-${createHash('sha256').update(dir).digest('hex').slice(0, 16)}`;
}
// The signed-in window is 500x1082; Chrome's own toolbar leaves this page area. Measured under
// Xvnc and openbox at 100% zoom on Chrome for Testing 159 (935, below its "Chrome for Testing" bar)
// and Google Chrome 159 (991): recheck when the browser pin changes.
const CFT_PHONE_VIEWPORT = ['500', '935'];
const CHROME_PHONE_VIEWPORT = ['500', '991'];
export const MANAGED_BROWSER_MARKER = '/etc/hermit/managed-browser';
// The Docker image's browser, from its marker. Images built before the marker named its binary carry
// Chrome for Testing; a missing marker means no managed browser in the image.
export function managedImageBrowser(marker = MANAGED_BROWSER_MARKER): { binary: string; chromeVersion?: string } | null {
  let lines: string[];
  try { lines = fs.readFileSync(marker, 'utf8').split('\n'); } catch { return null; }
  const value = (key: string) => lines.find(line => line.startsWith(`${key}=`))?.slice(key.length + 1);
  const binary = value('binary');
  return { binary: binary && path.isAbsolute(binary) ? binary : CFT_BINARY, chromeVersion: value('chrome') };
}
// Page area for the phone layout: only the bundled Chrome for Testing shows the extra bar.
export function phoneViewport(dir = hermitDir(), deployment = browserDeployment(dir), marker = MANAGED_BROWSER_MARKER, system = () => systemChrome(dir)): string[] {
  const noBar = readSettledConfig(dir).browser.executable_path
    || (deployment === 'container' && managedImageBrowser(marker)?.binary === CHROME_BINARY)
    || (deployment === 'host' && system() !== null);
  return noBar ? CHROME_PHONE_VIEWPORT : CFT_PHONE_VIEWPORT;
}
// Present while the agent's `set viewport` or `set device` overrides the phone layout.
export function viewportOverrideMarker(dir: string): string {
  return path.join(browserSocketDir(dir), 'viewport-override');
}
export function browserEnabled(dir = hermitDir()): boolean {
  return readSettledConfig(dir).browser.enabled === true;
}
export function dockerfileHasOwnBrowser(file: string): boolean {
  try {
    let managed = false;
    let delimited = false;
    return fs.readFileSync(file, 'utf8').split('\n').some(line => {
      if (line === '# --- managed browser ---') { delimited = true; return false; }
      if (line === '# --- end managed browser ---') { delimited = false; return false; }
      if (delimited) return false;
      if (line.startsWith('# Managed browser')) { managed = true; return false; }
      if (managed) {
        if (line.trim() && !line.endsWith('\\')) managed = false;
        return false;
      }
      return line.includes('agent-browser');
    });
  } catch (error: any) { if (error.code === 'ENOENT') return false; throw error; }
}

export function browserHostPlatform(): NodeJS.Platform { return process.platform; }

// An installed Google Chrome where Google's package puts it. agent-browser's own discovery is not
// used: it prefers its download cache and accepts Chromium or Brave, which lack the brand hint.
export function systemChromePath(platform = browserHostPlatform(), home = os.homedir()): string | null {
  const candidates = platform === 'darwin' ? ['/Applications', path.join(home, 'Applications')].map(dir => path.join(dir, MAC_CHROME_APP))
    : platform === 'linux' ? [CHROME_BINARY] : [];
  return candidates.find(file => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } }) ?? null;
}
/** The host's Google Chrome when `browser.chrome` selects it, else null for the bundled Chrome for Testing. */
export function systemChrome(dir = hermitDir(), platform = browserHostPlatform()): string | null {
  return readSettledConfig(dir).browser.chrome === 'chrome' ? systemChromePath(platform) : null;
}
/** The four-part version a Chrome binary reports, for the user agent anonymous sessions send. */
export function chromeBinaryVersion(binary: string): string | undefined {
  try {
    const result = Bun.spawnSync([binary, '--version'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 5000 });
    return result.stdout.toString().match(/(\d+\.\d+\.\d+\.\d+)/)?.[1];
  } catch { return undefined; }
}

export function browserUserAgent(version: string | undefined, platform: NodeJS.Platform): string | undefined {
  const major = version?.match(/^(\d+)\.\d+\.\d+\.\d+$/)?.[1];
  if (!major || !['linux', 'darwin'].includes(platform)) return undefined;
  const token = platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${token}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function installedBrowser(data = browserDataDir()) {
  if (!fs.existsSync(data)) return null;
  const dirs = fs.readdirSync(data).filter(name => /^\d[^/]*$/.test(name)).map(name => path.join(data, name))
    .filter(dir => fs.existsSync(path.join(dir, 'complete.json')))
    .map(dir => ({ dir, mtime: fs.statSync(dir).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  for (const { dir } of dirs) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, 'complete.json'), 'utf8'));
      if (![record.binary, record.chrome].every(value => typeof value === 'string' && !value.includes('..') && !path.isAbsolute(value))) continue;
      const binary = path.join(dir, record.binary), chrome = path.join(dir, record.chrome);
      fs.accessSync(binary, fs.constants.X_OK); fs.accessSync(chrome, fs.constants.X_OK);
      if (fs.readFileSync(path.join(dir, 'config.json'), 'utf8').trim() !== '{}') continue;
      const chromeVersion = path.basename(dir).match(/-(\d+\.\d+\.\d+\.\d+)$/)?.[1];
      return { dir, binary, chrome, chromeVersion, config: path.join(dir, 'config.json'), novnc: path.join(dir, 'novnc') };
    } catch {}
  }
  return null;
}

export function browserViewerPaths(dir = hermitDir()) {
  if (browserDeployment(dir) === 'container') return { novncRoot: '/opt/novnc', vncSocket: path.join(browserSocketDir(dir), 'vnc.sock') };
  const browser = installedBrowser();
  if (!browser) throw new Error('browser_install_missing: run hermitd run browser-host');
  return { novncRoot: browser.novnc, vncSocket: path.join(browserSocketDir(dir), 'vnc.sock') };
}

// With `system`, a second profile gives the system Google Chrome the same user namespace right.
export function browserAppArmorProfile(data: string, system?: string | null): string {
  return `abi <abi/4.0>,
include <tunables/global>
profile hermit-browser "${data}/*/chrome/chrome" flags=(unconfined) {
  userns,
  include if exists <local/hermit-browser>
}
${system ? `profile hermit-google-chrome "${system}" flags=(unconfined) {
  userns,
  include if exists <local/hermit-google-chrome>
}
` : ''}`;
}

export const BROWSER_PACKAGE_COMMANDS = ['Xvnc', 'openbox', 'xrandr'];
export const APPARMOR_PROFILE_FILE = '/etc/apparmor.d/hermit-browser';
export function browserImageProbe(compose: string): string[] {
  return ['docker', 'compose', ...composeFiles(path.dirname(compose)), 'exec', '-T', 'hermit', 'grep', '-qx', 'display=plugin', MANAGED_BROWSER_MARKER];
}
// Ubuntu's apparmor package ships this profile for Google Chrome's binary.
const DISTRO_CHROME_PROFILE = '/etc/apparmor.d/chrome';
interface AppArmorOptions { restriction?: () => string; profileFile?: string; systemChrome?: string | null; distroProfile?: () => boolean }
/** The hermit profile this host needs: the system Chrome gets its own block only without the distro's. */
export function expectedAppArmorProfile(data: string, options: AppArmorOptions = {}): string {
  const distro = options.distroProfile ?? (() => fs.existsSync(DISTRO_CHROME_PROFILE));
  return browserAppArmorProfile(data, options.systemChrome && !distro() ? options.systemChrome : null);
}
export function appArmorProfileMissing(data: string, options: AppArmorOptions = {}): boolean {
  let restricted = '';
  try { restricted = (options.restriction ?? (() => fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8')))().trim(); } catch {}
  if (restricted !== '1') return false;
  let profile = '';
  try { profile = fs.readFileSync(options.profileFile ?? APPARMOR_PROFILE_FILE, 'utf8'); } catch {}
  return profile !== expectedAppArmorProfile(data, options);
}
export interface BrowserPrerequisiteOptions extends AppArmorOptions {
  data?: string; platform?: NodeJS.Platform; which?: (name: string) => string | null;
  libraries?: (chrome: string) => string | null;
}
export function browserHostPrerequisite(options: BrowserPrerequisiteOptions = {}): string | null {
  const data = options.data ?? browserDataDir();
  const browser = installedBrowser(data);
  if (!browser) return 'browser binary missing';
  if ((options.platform ?? browserHostPlatform()) !== 'linux') return null;
  const system = options.systemChrome !== undefined ? options.systemChrome : systemChrome(undefined, 'linux');
  const which = options.which ?? (name => Bun.which(name));
  if (BROWSER_PACKAGE_COMMANDS.some(name => !which(name))) return 'display packages missing';
  const libraries = options.libraries ?? (chrome => {
    const result = Bun.spawnSync(['ldd', chrome], { timeout: 5000, stdout: 'pipe', stderr: 'pipe' });
    return result.exitCode || (result.stdout.toString() + result.stderr.toString()).includes('not found') ? 'Chrome libraries missing' : null;
  });
  const missing = libraries(system ?? browser.chrome);
  if (missing) return missing;
  return appArmorProfileMissing(data, { ...options, systemChrome: system }) ? 'Chrome sandbox prerequisite missing' : null;
}
