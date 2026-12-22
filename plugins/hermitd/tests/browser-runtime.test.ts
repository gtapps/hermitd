import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { browserDeployment, browserDataDir, browserProfile, browserEnabled, browserSocketDir, dockerfileHasOwnBrowser, managedImageBrowser, phoneViewport, systemChrome, systemChromePath, expectedAppArmorProfile, browserAppArmorProfile, browserHostPrerequisite } from '../scripts/lib/browser-runtime';
import { render } from '../scripts/render-docker-templates';
import { registerProject } from '../scripts/lib/host-registry';
import { freshDirFactory } from './helpers/workdir';
const { freshDir, cleanup } = freshDirFactory('browser-runtime-');
afterAll(cleanup);

test('Compose identifies a Docker deployment regardless of runtime mode', () => {
  const project = freshDir();
  const dir = path.join(project, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  expect(browserDeployment(dir, true)).toBe('container');
  expect(browserDeployment(dir, false)).toBe('host');
  fs.writeFileSync(path.join(project, 'docker-compose.hermit.yml'), 'services: {}');
  expect(browserDeployment(dir, false)).toBe('docker_host');
  fs.writeFileSync(path.join(dir, 'state/runtime.json'), JSON.stringify({ runtime_mode: 'tmux' }));
  expect(browserDeployment(dir, false)).toBe('docker_host');
  expect(browserProfile(dir, 'host')).toBe(path.join(fs.realpathSync(project), '.claude.local/browser/profile'));
  expect(browserProfile(dir, 'docker_host')).toBe('/home/claude/.claude/browser/profile');
  expect(browserEnabled(dir)).toBe(true);
  fs.writeFileSync(path.join(dir, 'config.json'), '{"browser":{"enabled":false}}');
  expect(browserEnabled(dir)).toBe(false);
  expect(browserSocketDir(dir)).not.toBe(browserSocketDir(dir + '-other'));
  expect(browserDataDir('/local/plugins/hermitd')).toEndWith('/hermitd-inline/browser');
  expect(browserDataDir('/marketplaces/example/plugins/hermitd')).toEndWith('/hermitd-example/browser');
});
test('a registry row identifies a Docker deployment without Compose', () => {
  const project = fs.realpathSync(freshDir());
  const dir = path.join(project, '.hermit');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  const root = path.join(project, 'cache/mp/hermitd/1');
  const previous = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = path.join(project, 'plugins');
  try {
    registerProject(project, root, 'docker');
    expect(browserDeployment(dir, false, root)).toBe('docker_host');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
    else process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = previous;
  }
});

test('only operator browser installations count as a conflict', () => {
  const file = path.join(freshDir(), 'Dockerfile.hermit');
  expect(dockerfileHasOwnBrowser(file)).toBe(false);
  fs.writeFileSync(file, '# Managed browser (pins)\nRUN npm install agent-browser \\\n  && touch /etc/hermit/managed-browser\n');
  expect(dockerfileHasOwnBrowser(file)).toBe(false);
  fs.appendFileSync(file, 'RUN npm install agent-browser\n');
  expect(dockerfileHasOwnBrowser(file)).toBe(true);
});

test('delimited managed browser is excluded while operator installs remain visible', () => {
  const file = path.join(freshDir(), 'Dockerfile.hermit');
  const { dockerfile } = render({ networkMode: 'bridge', gitIdentityMount: true });
  fs.writeFileSync(file, dockerfile);
  expect(dockerfileHasOwnBrowser(file)).toBe(false);
  fs.appendFileSync(file, '\nRUN npm install agent-browser\n');
  expect(dockerfileHasOwnBrowser(file)).toBe(true);
  fs.writeFileSync(file, 'RUN npm install agent-browser\n' + dockerfile);
  expect(dockerfileHasOwnBrowser(file)).toBe(true);
});

test('the image marker names the browser, and the phone page height follows it', () => {
  const dir = path.join(freshDir(), '.hermit');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  const marker = path.join(dir, 'marker');
  expect(managedImageBrowser(marker)).toBeNull();
  expect(phoneViewport(dir, 'container', marker)).toEqual(['500', '935']);
  fs.writeFileSync(marker, 'display=plugin\nchrome=159.0.8154.59\n');
  expect(managedImageBrowser(marker)).toEqual({ binary: '/opt/chrome-linux64/chrome', chromeVersion: '159.0.8154.59' });
  expect(phoneViewport(dir, 'container', marker)).toEqual(['500', '935']);
  fs.writeFileSync(marker, 'display=plugin\nchrome=159.0.8154.58\nbinary=/opt/google/chrome/chrome\n');
  expect(managedImageBrowser(marker)).toEqual({ binary: '/opt/google/chrome/chrome', chromeVersion: '159.0.8154.58' });
  expect(phoneViewport(dir, 'container', marker)).toEqual(['500', '991']);
  expect(phoneViewport(dir, 'host', marker, () => null)).toEqual(['500', '935']);
  expect(phoneViewport(dir, 'host', marker, () => '/opt/google/chrome/chrome')).toEqual(['500', '991']);
  fs.writeFileSync(path.join(dir, 'config.json'), '{"browser":{"executable_path":"google-chrome"}}');
  expect(phoneViewport(dir, 'host', marker, () => null)).toEqual(['500', '991']);
});

test('browser.chrome selects a system Google Chrome only where Google installs it', () => {
  const home = freshDir(), app = path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  if (!fs.existsSync('/Applications/Google Chrome.app')) {
    expect(systemChromePath('darwin', home)).toBeNull();
    fs.mkdirSync(path.dirname(app), { recursive: true });
    fs.writeFileSync(app, '', { mode: 0o755 });
    expect(systemChromePath('darwin', home)).toBe(app);
  }
  expect(systemChromePath('win32', home)).toBeNull();
  const dir = path.join(freshDir(), '.hermit');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), '{"browser":{"chrome":"chrome-for-testing"}}');
  expect(systemChrome(dir, 'linux')).toBeNull();
  expect(systemChrome(dir, 'darwin')).toBeNull();
});

test('the AppArmor profile covers a system Chrome only when the distro ships none', () => {
  const data = '/data/browser', chrome = '/opt/google/chrome/chrome';
  expect(expectedAppArmorProfile(data, { systemChrome: chrome, distroProfile: () => false })).toBe(browserAppArmorProfile(data, chrome));
  expect(expectedAppArmorProfile(data, { systemChrome: chrome, distroProfile: () => true })).toBe(browserAppArmorProfile(data));
  expect(expectedAppArmorProfile(data, { systemChrome: null, distroProfile: () => false })).toBe(browserAppArmorProfile(data));
  expect(browserAppArmorProfile(data, chrome)).toContain(`profile hermit-google-chrome "${chrome}" flags=(unconfined) {\n  userns,`);
});

test('host prerequisites check the libraries of the browser that runs', () => {
  const data = freshDir(), install = path.join(data, '1-2');
  fs.mkdirSync(path.join(install, 'chrome'), { recursive: true });
  for (const file of ['agent-browser', 'chrome/chrome']) fs.writeFileSync(path.join(install, file), '', { mode: 0o755 });
  fs.writeFileSync(path.join(install, 'config.json'), '{}');
  fs.writeFileSync(path.join(install, 'complete.json'), '{"binary":"agent-browser","chrome":"chrome/chrome"}');
  const checked: string[] = [];
  const options = { data, platform: 'linux' as const, which: (name: string) => name === 'xrandr' ? null : name, restriction: () => '0', libraries: (chrome: string) => { checked.push(chrome); return null; } };
  expect(browserHostPrerequisite({ ...options, systemChrome: '/opt/google/chrome/chrome' })).toBeNull();
  expect(browserHostPrerequisite({ ...options, systemChrome: null })).toBeNull();
  expect(browserHostPrerequisite({ ...options, systemChrome: null, libraries: () => 'missing library' })).toBe('missing library');
  expect(checked).toEqual(['/opt/google/chrome/chrome', path.join(install, 'chrome/chrome')]);
});
