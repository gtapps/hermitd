export const BROWSER_PINS = {
  agent: { version: '0.45.1', url: 'https://registry.npmjs.org/agent-browser/-/agent-browser-0.45.1.tgz', integrity: 'sha512-Uqhols+f/lDzeUCIfbqlAFuDg2i0BoPRLruFN+hoXJVsGENUVfB77Cgs0MI5WgtqIw3Jp+dWFqsgsI+MyaM/6Q==',
    // Upstream ships each native binary as its own @agent-browser/cli-<key> package.
    native: {
      'linux-x64-gnu': 'sha512-Qx8QtvN/t893L5IlOCPhM5N36k0687ER++Ha+z/80i7k9WiFbEwYM/uPbBuJIRntuoc6mHI5TSxeBNFm4RaQvA==',
      'linux-x64-musl': 'sha512-pNTzP0ISDf6u1jhoyqTM9ISfeFp/nE29fx3paYp52kugjG4TiB6dbPAkwX/Dk33rotxGBuUw4+4cp7p+hBDB3A==',
      'linux-arm64-gnu': 'sha512-9vX0bkQ/HbkJ5fkt/i2Yie2wM8uKZLE2jMn8PhhQwh/J8hTdSJu6yCmmmha2KJFHbefGtAfTu/AYk+8eN4T56A==',
      'linux-arm64-musl': 'sha512-5nwemF2F+afFQLzGoK4q+M0KeyU/tbgA9eTWkOizjWPVDj8V8WWLygJHGeBY8t6ewsn9xqnVIy3UoDdZnzaiaQ==',
      'darwin-x64': 'sha512-p8oXKsVm0upt1GrE0tWNouL4PtrBpW3GI0vfhzACjF8hDodB8kvEdDLj22OrolLUy+Gl0SskbbtAaKQ/hAWYJg==',
      'darwin-arm64': 'sha512-aXZ6WQx0vTf+vnxytm1B7ycprkcJ82NA8PzCXj9XisvhTeD0OqlJGMeKxgXXtEdZWY1/CI0oEUbMotcX4p2mfg==',
    } },
  chrome: { version: '159.0.8154.59', checksums: {
    linux64: '90a50ae501264dcba9ebacf3986475a8ca4fc42c455d06e431da85bea4cca423',
    'linux-arm64': 'fe56e982b4c76a71884a0ebc624ad8c0e47a8b64675bca90e588036adfac3fe9',
    'mac-arm64': 'f5ee4cd641f1c3b0b15ec3f5126881fc08a9bf61a35c84b869379c842b6da0b4',
    'mac-x64': 'e1d5e822c1d4041ca189a316996476d88f1925169d6f8398e1d2234f55eece05',
  } },
  novnc: { version: '1.7.0', url: 'https://registry.npmjs.org/@novnc/novnc/-/novnc-1.7.0.tgz', checksum: '32689f18d6abe96bc6530828a6bd0b9ae33bda07c083a6575ed255b5a8f2e903' },
  // Opens the temporary takeover link. Cloudflare supports a release for one year.
  cloudflared: { version: '2026.12.2', checksums: {
    amd64: '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2',
    arm64: '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947',
  } },
} as const;

// Where each Docker image browser lives; the image marker names the one it carries. CHROME_BINARY is
// also where Google's Linux package puts it on a host.
export const CFT_BINARY = '/opt/chrome-linux64/chrome';
export const CHROME_BINARY = '/opt/google/chrome/chrome';
// The app bundles agent-browser's own discovery checks, under /Applications and ~/Applications.
export const MAC_CHROME_APP = 'Google Chrome.app/Contents/MacOS/Google Chrome';
// `browser.chrome` values: stable Google Chrome, or the pinned Chrome for Testing build.
export const CHROME_BUILDS = ['chrome', 'chrome-for-testing'] as const;
export type ChromeBuild = typeof CHROME_BUILDS[number];
// Google's signed apt repository, the same lines in a Docker image and on a host. Google's package
// then moves the source to its own keyring and file on install.
export const GOOGLE_CHROME_KEY_URL = 'https://dl.google.com/linux/linux_signing_key.pub';
export const GOOGLE_CHROME_KEYRING = '/etc/apt/keyrings/google-chrome.asc';
export const GOOGLE_CHROME_LIST = '/etc/apt/sources.list.d/google-chrome.list';
export function googleChromeAptLine(arch: string): string {
  return `deb [arch=${arch} signed-by=${GOOGLE_CHROME_KEYRING}] https://dl.google.com/linux/chrome/deb/ stable main`;
}

export type BrowserSetting = { key?: string; flags: readonly string[]; value?: true; verdict: 'pass' | 'strip' | 'unsafe' };
// agent-browser settings the wrapper governs, classified for one agent-browser version: classify any
// new flags and update agent_version with each pin bump. One verdict covers a setting's browser.options
// key and its command-line flags; `value` marks flags that take a value. A listed flag without `value`
// takes an optional true or false, as upstream's GLOBAL_BOOL_FLAGS reads it. Unlisted keys and flags pass.
// strip: the wrapper sets it itself (the key is refused, the flag dropped). unsafe: allowed only when
// browser.unsafe lists the key; cdp, autoConnect, provider, restore and state attach or keep a browser
// the wrapper does not manage.
// pass: reaches agent-browser unchanged; listed so its value is never read as the command.
export const BROWSER_FLAGS: { agent_version: string; settings: readonly BrowserSetting[] } = {
  agent_version: '0.45.1',
  settings: [
    { key: 'session', flags: [], verdict: 'strip' },
    { key: 'sessionName', flags: ['--session-name'], value: true, verdict: 'strip' },
    { key: 'namespace', flags: ['--namespace'], value: true, verdict: 'strip' },
    { key: 'profile', flags: ['--profile'], value: true, verdict: 'strip' },
    { key: 'encryptionKey', flags: [], verdict: 'strip' },
    { key: 'actionPolicy', flags: ['--action-policy'], value: true, verdict: 'strip' },
    { key: 'headed', flags: ['--headed'], verdict: 'strip' },
    { key: 'executablePath', flags: ['--executable-path'], value: true, verdict: 'strip' },
    { key: 'args', flags: ['--args'], value: true, verdict: 'strip' },
    { key: 'engine', flags: ['--engine'], value: true, verdict: 'strip' },
    { key: 'streamPort', flags: [], verdict: 'strip' },
    { key: 'dashboardAllowedOrigins', flags: [], verdict: 'strip' },
    { flags: ['--config', '--idle-timeout', '--user-agent'], value: true, verdict: 'strip' },
    { key: 'cdp', flags: ['--cdp', '--cdp-headers'], value: true, verdict: 'unsafe' },
    { key: 'autoConnect', flags: ['--auto-connect'], verdict: 'unsafe' },
    { key: 'provider', flags: ['-p', '--provider'], value: true, verdict: 'unsafe' },
    { key: 'restore', flags: ['--restore', '--restore-save', '--restore-check-url', '--restore-check-text', '--restore-check-fn'], value: true, verdict: 'unsafe' },
    { key: 'state', flags: ['--state'], value: true, verdict: 'unsafe' },
    { key: 'plugins', flags: [], verdict: 'unsafe' },
    { key: 'extensions', flags: ['--extension'], value: true, verdict: 'unsafe' },
    { key: 'initScripts', flags: ['--init-script'], value: true, verdict: 'unsafe' },
    { key: 'enable', flags: ['--enable'], value: true, verdict: 'unsafe' },
    { key: 'allowFileAccess', flags: ['--allow-file-access'], verdict: 'unsafe' },
    { key: 'ignoreHttpsErrors', flags: ['--ignore-https-errors'], verdict: 'unsafe' },
    { key: 'caCert', flags: ['--ca-cert'], value: true, verdict: 'unsafe' },
    { flags: ['--hide-scrollbars', '--observe', '--smooth-scrolling', '--json', '--webgpu', '--no-webmcp', '--debug', '--no-auto-connect',
      '--pin-tab', '--no-pin-tab', '--no-ca-cert', '--use-system-ca', '--annotate', '--content-boundaries', '--confirm-interactive',
      '--no-auto-dialog', '--relaunch', '-v', '--verbose', '-q', '--quiet', '--offline', '--quick', '--fix'], verdict: 'pass' },
    { flags: ['--headers', '--proxy', '--proxy-bypass', '--device', '--screenshot-dir', '--screenshot-quality', '--screenshot-format',
      '--input-mode', '--color-scheme', '--download-path', '--max-output', '--allowed-domains', '--capture', '--confirm-actions', '--model', '--max-sessions', '--capabilities'], value: true, verdict: 'pass' },
  ],
};
