#!/usr/bin/env bash
# $1 is browser.enabled. Later words: operators (only operators may answer permission prompts), mention (the admin's Discord mention), chrome (chrome: true),
# links (temporary takeover links, no Tailscale address), address (links on the operator's own address), monitor (the handback monitor).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/seed.sh" "$1"
config=.hermit/config.json
bun -e '
const [file, enabled, ...flags] = process.argv.slice(1);
const config = await Bun.file(file).json();
if (enabled === "true") {
  const mentions = flags.includes("mention") ? { discord: "<@100000000000000001>" } : {};
  Object.assign(config.browser, {
    admins: [{ login: "admin@example.test", mentions }],
    port: 8443,
    host: "agent.example.test",
  });
}
if (flags.includes("links") || flags.includes("address")) Object.assign(config.browser, { port: null, host: null });
if (flags.includes("links")) config.browser.temporary_links = true;
if (flags.includes("address")) Object.assign(config.browser, { link_url: "https://browser.example.test", link_port: 6180 });
if (flags.includes("monitor")) config.monitors = [{ id: "browser-handback", description: "Browser control handed back", class: "stream", enabled: true, command: ".hermit/bin/hermitd-run browser events" }];
if (flags.includes("operators")) config.grants = { ...config.grants, "work:permission-prompt": ["operators"] };
if (flags.includes("chrome")) config.chrome = true;
await Bun.write(file, JSON.stringify(config) + "\n");
' "$config" "$@"
