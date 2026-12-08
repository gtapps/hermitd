export const BROWSER_PINS = {
  agent: { version: '0.45.0', url: 'https://registry.npmjs.org/agent-browser/-/agent-browser-0.45.0.tgz', integrity: 'sha512-lzdtbRwTthLy/2FyxYBWpiI7rg6CGojoVjym1UP59hWwdTYDGSO13XwzQiEvYaInvDstHmNC5UBW7rXp6vMXMA==',
    // Upstream ships each native binary as its own @agent-browser/cli-<key> package.
    native: {
      'linux-x64-gnu': 'sha512-3Ep+BDxFHLEqPElw/68w1OWJNs+/ucQ9RvJ47O2weqsXCLvjiDF2pmVhteXcMgbH0hUI3QK6+LG3/2ZIuC2jBQ==',
      'linux-x64-musl': 'sha512-Tv3kZpTPFUZ7HFJj4yv5RX7ZkYaopnV9ARanKqpNI2H+hyHpV1Nb9icVLyshZdUCMRyU5rem6+YD5ZIXjv2HOg==',
      'linux-arm64-gnu': 'sha512-CpYFt3QaKtnKoytgXHt/pdQjN5ZSC179YrXXhLATEGxNhyJgfuSyHGPrAtfSJ1EKDEWwhcf7Lm1yn7UKBiT8XQ==',
      'linux-arm64-musl': 'sha512-LN9wXyxic18Lotfdm0K3KN/Q5dHkYJgXL+ppx4PyGMe2p0mGdOmvQsrNLF+e2iyk9+KLWWN8Y7DnJ9kejrGs3w==',
      'darwin-x64': 'sha512-ILY9co+hxsupMFvKsh+qi3+5I2QiDM44eEgf/3S8scKpP4rVX/vXEk6gScJQ9fw4qQyg37A58JLqbVSZbKUsbw==',
      'darwin-arm64': 'sha512-5oXJso0waXDJ4JhRlf0HMFWPfzCVGCDsAmQKrN05cDluqCCUj55ImWK0XEtiFkjwdJDpHJIJV3f6OOJD+K85Bg==',
    } },
  chrome: { version: '158.0.8127.88', checksums: {
    linux64: '59e3b43f8b3aaa292238fbdcfb36a93127debd53e212510dcdc2cc8812b4b57e',
    'linux-arm64': '91669b5de79af808d498037dd974e4b09461776a1b5240b3bb656abd17e5d3ab',
    'mac-arm64': '6caf16b007aafaf6d4a4db252262be8ebbf0d91a2af005257e388996dbe463d6',
    'mac-x64': '4529a2bdbea10cf69f79b8b0ff43a5a23e8dc8b033da85cbe873afb81855579a',
  } },
  novnc: { version: '1.7.0', url: 'https://registry.npmjs.org/@novnc/novnc/-/novnc-1.7.0.tgz', checksum: '32689f18d6abe96bc6530828a6bd0b9ae33bda07c083a6575ed255b5a8f2e903' },
} as const;

export type BrowserSetting = { key?: string; flags: readonly string[]; value?: true; verdict: 'pass' | 'strip' | 'unsafe' };
// agent-browser settings the wrapper governs, classified for one agent-browser version: classify any
// new flags and update agent_version with each pin bump. One verdict covers a setting's browser.options
// key and its command-line flags; `value` marks flags that take a value. Unlisted keys and flags pass.
// strip: the wrapper sets it itself (the key is refused, the flag dropped). unsafe: allowed only when
// browser.unsafe lists the key; cdp, autoConnect, provider, restore and state attach or keep a browser
// the wrapper does not manage.
// pass: reaches agent-browser unchanged; listed so its value is never read as the command.
export const BROWSER_FLAGS: { agent_version: string; settings: readonly BrowserSetting[] } = {
  agent_version: '0.45.0',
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
    { flags: ['--hide-scrollbars'], verdict: 'pass' },
    { flags: ['--headers', '--proxy', '--proxy-bypass', '--device', '--screenshot-dir', '--screenshot-quality', '--screenshot-format',
      '--input-mode', '--color-scheme', '--download-path', '--max-output', '--allowed-domains', '--capture', '--confirm-actions', '--model'], value: true, verdict: 'pass' },
  ],
};
