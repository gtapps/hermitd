# Phone sign-in setup

Run only when the operator wants phone takeover. Takeover is inactive until setup; public anonymous browser tasks need none of this. Use the settings route for every config write, with its native permission prompt. Never edit config directly or bypass a declined prompt.

## Choose the route

Offer the routes in plain words and let the operator pick one. Recommend by use: their own public address when they run agents for other people or rely on takeovers, a temporary link for a demo or occasional use, and Tailscale when only they and their own team take over.

- **Temporary link.** The agent sends an admin a private link that opens in any browser. The link runs through Cloudflare, puts the signed-in browser behind a public address while it is open, and ends when they hand back. Cloudflare offers these addresses for testing and may refuse one. Research preview.
- **Their own public address.** The same private link on an address the operator runs: Tailscale Funnel, a named Cloudflare tunnel or a proxy. It has no link limit. Research preview.
- **Tailscale.** The address opens only on devices in the operator's tailnet, and each admin installs Tailscale.

For an operator who runs agents for other people, see "Which route to choose" in [Take over links](../../docs/how-to-use.md#take-over-links).

A choice made once stays in config, so do not ask again.

## Set up links

1. Collect the browser admins as in step 1 of [Set up Tailscale](#set-up-tailscale), without a Tailscale login: `login` is any short name for the person. For Discord the mention is `<@user id>`, and for Telegram the person's numeric id. Ask each admin to send the agent a direct message once, so it can write to them privately. Keep the admins already in config.
2. Turn on the route the operator chose:

   ```bash
   .hermit/bin/hermitd-run settings-edit .hermit/config.json set browser.temporary_links true
   .hermit/bin/hermitd-run settings-edit .hermit/config.json set browser.link_url '"https://browser.example.com"'
   ```

3. When `/hermitd:watch status` has no `browser-handback` monitor, declare it:

   ```bash
   .hermit/bin/hermitd-run settings-edit .hermit/config.json append monitors '{"id":"browser-handback","description":"Browser control handed back","class":"stream","enabled":true,"command":".hermit/bin/hermitd-run browser events"}'
   ```

4. For a temporary link, setup is done unless Docker runs with the network guard on: ask the operator to run `hermitd restart` on the host once, which lets the tunnel through. For their own address, ask them to run `hermitd run browser-host` on the host from the project root. It opens the local port, saves `browser.link_port` and prints where the address must point; Funnel, a named tunnel or a proxy is theirs to start. Then confirm the `browser-link` row of `/hermitd:hermit-doctor` is `ok`.
5. Return to the task that needed the sign-in and send its link with [takeover-link.md](takeover-link.md).

## Set up Tailscale

1. Collect the short list of browser admins in the current conversation. Ask for each person's exact Tailscale login and their mention or id for every channel where login requests may appear. The shape is `[{"login":"person@example.com","mentions":{"channel-name":"handle or id"}}]`; channel names are arbitrary. Confirm who will be allowed to drive the shared signed-in browser, then run:

   ```bash
   .hermit/bin/hermitd-run settings-edit .hermit/config.json set browser.admins '<admins JSON>'
   ```

2. Explain that each admin installs Tailscale on their phone once and joins the same tailnet. A tagged phone has no user identity and is refused. The viewer is tailnet-only through Serve; never point Funnel or another public address at it. The agent, host processes reaching loopback, and containers reaching port 6080 on the same Docker network can forge the identity header; this is not a boundary against them.
3. After the step 1 write succeeds, print one host command once in this setup conversation, to run from this project's root on the host. Ask for it even if it ran before: a run without admins sets up only the display.

   ```bash
   hermitd run browser-host
   ```

   With links on, the command is `hermitd run browser-host tailscale`. It needs the host Tailscale CLI for takeover. On Docker it also needs Docker server 28.0.0 or newer and a rebuilt managed-browser image; it adds only the viewer mapping and recreates without rebuilding. On Linux/WSL2 tmux it installs missing packages, Chrome libraries and the AppArmor profile with terminal sudo prompts, then starts the display; see [host-setup.md](host-setup.md). It refuses takeover on a macOS host outside Docker and on interactive hermits. Both paths save `browser.port` and `browser.host`, preserve other Serve routes, and verify that a direct request without an identity header is refused. After that check passes, it registers the `browser-handback` stream monitor (`.hermit/bin/hermitd-run browser events`), preserving every other monitor. It prints a sudo command if Serve denies access. Do not run it inside the hermit container. Ask for its result in this conversation; on failure explain the reported blocker instead of declaring setup complete or repeatedly printing the host command.
4. Verify the host command reported ready and that `browser.port` and `browser.host` are set in config. Build login links only from those fields; never record a second address in knowledge or guess a tailnet host. Confirm with `/hermitd:watch status` that the `browser-handback` monitor is enabled and running; if it is not, report that setup is incomplete. Confirm the admin can open that address on their phone and is admitted. The live phone login gate remains required before rollout. Tell the operator setup is ready only after these checks; future logins use Take over and Hand back from the same conversation, with no recurring terminal command.
