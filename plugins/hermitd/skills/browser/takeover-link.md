# Take over links

One admin gets a private link that opens the signed-in browser on any phone or computer, with nothing to install. The script picks the route: the operator's own address when `browser.link_url` is set, otherwise a temporary Cloudflare address.

## Send the link

1. Choose the person from `browser.admins` and block the task on that login, as in the sign-in flow of `SKILL.md`. For a secret handoff, wait for `armed` first.
2. Write the message in the language that person uses, say what to do there (tap Take over, do the step, then Hand back), that the link is for them alone, and that it stops working after ten minutes if they do not use it. Put `{link}` once where the link belongs. Pass it to `browser-link` (Commands) on stdin, with a heredoc whose delimiter is quoted.

   On Discord and Telegram the script sends the message to that person's private chat itself, and the link never appears in the result. In a one-to-one conversation in the terminal, an app or another channel, run `browser-link-here` (Commands) with no message instead: `open` returns `link`, which goes in your reply to that person and nowhere else. A room with more than one reader never gets a link, whoever asks.
3. Tell the person you are preparing the link, run `browser-link` or `browser-link-here` with Bash `run_in_background: true` and a 300000 ms timeout, and end the turn.
   When Claude Code reports completion, read the command result and follow the Results table in the original conversation, even if another chat has since arrived.
4. In the conversation the task came from, say that the link went to that person privately. Then wait for the `browser-handback` event.

A person who asks for a new link gets one the same way; it replaces the earlier one. When a link ends unused, stay quiet: the task keeps waiting, and the next message about it can offer a new link. An `expired` or `released` event is handled as in `SKILL.md`. A link works only in the browser that first tapped Take over. If the person cannot return to that browser, a trusted controller sends `!release`, then you send a new link.

## Results

| Result | Action |
|---|---|
| `sent` | Do step 4. |
| `open` | Put `link` in your reply only to the same person in the original one-to-one conversation, and repeat the steps: tap Take over, do the step, then Hand back. `login` names that person, not the account to sign in with. |
| `no_private_chat` | Ask that person to send the agent a direct message, then run the command again. When their stored mention is missing, or is not a Discord mention or a numeric Telegram id, a message alone is not enough: say it must also be saved, as in [setup.md](setup.md). |
| `refused`, `link_opening` | For the same request, say the link is still being prepared. Otherwise say another request is in progress and ask the person to try again shortly. End the turn without retrying. |
| Other `refused` | Say in plain words that no link could be opened and why, then stop: run the command again only when the person asks or the cause is fixed. Offer only the routes that are set up: `tailscale_link` in the result is the Tailscale address to use instead, sent as in `SKILL.md`. |

Reasons: `address_not_published` means the temporary address did not become available in time. `address_check_failed` means the agent could not check the address. `cloudflare_limit` means Cloudflare is not giving out temporary addresses right now, and `cloudflare_unavailable` or a `tunnel_*` reason that the temporary address could not start. `address_not_ready` means the local port behind the operator's own address is not open: ask them to run `hermitd run browser-host` on the host. `human_has_control` means someone is using the browser: wait for the hand back. `private_chat_only` means this is a Discord or Telegram conversation: use `browser-link` with a message. `links_off`, `handback_monitor_missing` and `not_an_admin` mean setup is incomplete: follow [setup.md](setup.md). `viewer_not_running` follows the `browser_display_missing` row in `SKILL.md`; `task_not_waiting_on_admin` means the task is not waiting for that person. Check the current task before acting and respect any cancellation or reassignment.

Only the script opens a link. Never run `cloudflared` or another tunnel, and never point one at the browser.
