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
