# Connector

The connector lets people you pair talk to the agent from their own AI app: Claude, ChatGPT, Grok or Gemini, typed or, where the app has it, by voice. Each person adds the agent as a custom connector; the assistant in their app calls the agent's tools and shows or speaks what the agent answers. The agent works in its usual session, with its memory and tools, and treats every connector sender as a plain member.

For your own typed steering from the Claude app, use [Remote Control](https://code.claude.com/docs/en/remote-control) instead: it gives you the full session. The connector is for voice, and for other people.

## What it covers

```
person in their AI app ──> your public HTTPS address (your tunnel)
  ──> trusted server (one per agent)
        sign-in, pairing, a per-person hourly cap, the message record
  ──> agent socket ──> hermitd-connector channel ──> the agent, as a member
  <── the agent's reply ──< shown or spoken in the app
```

- The trusted server keeps sign-in state and the message record in `~/.claude/hermitd/connector/<project>/`. On Docker the server runs in its own network namespace and keeps that store outside the agent's reach. The agent connects through a read-only socket mount.
- Each paired person gets their own chat. The agent sees one channel event per message with that person's label.
- `members_only: true` on the channel entry turns off every elevated path for it, the operator included: control commands, primary-operator and sign-in authority, unscoped recall, home pinning and notice routing. See the [config reference](config-reference.md).

## Enable it

Follow the [connector setup guide](../../hermitd-connector/docs/setup.md) from the host. Before pairing, confirm the person's identity through a channel you already trust. After pairing, have them send a harmless question from their app and confirm they see the reply in their own chat. A successful sign-in alone only checks access to the connector.

## How people connect

- **One person.** In their app they add a custom connector with the address `<public url>/mcp` and sign in. The page shows an 8-character pairing code, valid for 10 minutes. They give it to you by whatever means you already use, and you run `hermitd connector pair <code> --name Ana` on the host from the agent's folder, or `hermitd connector <agent-name> pair <code> --name Ana` from elsewhere, with the name shown by `hermitd list`. Their page then completes. If `channels.connector.allowed_users` is set, only the people in it get answers: when it leaves out the person you just paired, the output says so and gives the command that adds them. Pairing never changes that list, and an empty list stays a lockdown with no note. If someone left out writes anyway, the agent does not read the message. It asks the operator once whether to add them, showing the name they were paired with and their pairing ID, and tells the person once to ask for access. After a yes and the usual approval they have to write again. It asks nobody when the list is empty, or when the person is in `operators` but missing from the list, because a yes would make them an operator; add that ID yourself.
  Limits of that question:
  - Each pairing ID is asked about once, whatever the outcome. If you say no, or add someone and later take them off the list, the agent does not ask again. Ask it to add them if you change your mind.
  - If the question cannot be sent, or sending takes more than 8 seconds, the heartbeat tries again about a day later. The person may already have been told to ask for access.
  - If you edit the list yourself while the question is waiting, answer the question too, or it can come back a day later.
  - The yes, or a direct request to add someone, has to come from your own chat on another channel or from the terminal. Nothing said over the connector changes who has access.
- **A team.** On Claude Team and Enterprise plans an Owner adds the custom connector for the organisation once. Each member then connects and signs in individually and is paired one by one.
- **A spoken or typed turn.** The person speaks or types and their app calls the agent. Claude web and phone can follow a background task and show the reply when it arrives. When the agent asks the person to pick from options, the app shows them as a form. If the agent is offline, the message is held until it is back. If the agent restarted before answering, the next call says the message may not have been received.
- **Updates in ChatGPT Work.** In a Work chat, a paired person can ask ChatGPT to subscribe to the agent's replies and updates on their own tasks. Replies that arrive after a call has finished, task status changes and questions that need an answer can appear in the chat as task runs.

Where each app puts custom connectors, and who may add one, is the vendor's choice and changes over time:

- **Claude:** Customize > Connectors > Add custom connector. Free accounts can add one ([Anthropic help](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)).
- **ChatGPT:** developer mode, then add a custom MCP server ([OpenAI docs](https://developers.openai.com/api/docs/guides/developer-mode)). Plan limits apply, and it asks before each message because sending one is a write.
- **Grok:** grok.com/connectors > New Connector > Custom ([xAI docs](https://docs.x.ai/grok/connectors)).
- **Gemini:** Settings > Connected Apps > Add a custom app, on the web ([Google help](https://support.google.com/gemini/answer/17209137)); limited by region and account type.

Another app can connect only once its sign-in callback address is added to the trusted server, so a sign-in from it is refused until then.

## Limits

- On a tmux install the agent runs as the same user as the trusted server, so the split is not a boundary there, and nothing restarts the server if it dies until the next `hermitd start`; `/hermit-doctor` reports it meanwhile.
- A separate chat is not a private agent. Every person talks to the same session, which holds all its chats, its memory and the operator profile it loads, and uses the same tool accounts. The agent can repeat any of it to any paired person. People who must not see each other's work, or yours, need separate agents.
- A pairing is not a verified app account: it is whoever completed the sign-in page with the code you approved.
- Replies are an outbound path to every paired person.
- A file the agent sends is a link that works for anyone holding it until it expires, 24 hours after the person's app receives it. The file is removed then, or when the person is revoked. Each file can be up to 25 MB, with 10 files per reply.
- The words reaching the agent are written by the assistant in the person's app, which may also read web pages and mail. Member authority caps what such a turn can do; it does not prevent one.
- A tool result contains the agent's new messages in that chat. Those messages may answer an earlier turn. Claude voice and other apps that do not follow background tasks wait briefly and can check again. Voice mode may paraphrase a long message. A background task stops waiting for a reply after 30 minutes.
- Webhook updates go to built-in AI app hosts and exact hosts you add with `--event-host`. Apps without a subscription can check for replies by calling the connector again, unless the same person has a subscription elsewhere: a reply nobody is waiting for then goes to the subscribed app only. A background form nobody answers completes with the text already shown after 30 minutes.
- An app that unsubscribes while its own subscribe is still verifying the callback stays subscribed; it unsubscribes again to stop updates.
- A message sent just before an agent restart may be lost; the person is told and decides whether to repeat it.
- If the agent restarts while a Claude app task is running, the person may see the message delivery notice only when the task ends, up to 30 minutes later.
- Only the documented sign-in callbacks of the supported apps are accepted.
- Script alerts have no send path on this channel, and with `members_only` it is never chosen for notices.
- `enable` is refused for Docker agents on host networking.
- A flood of sign-in attempts on the public address can stop new sign-ins until it ends; people already paired keep working. Protection at the tunnel is yours.
  Apps on MCP 2026-07-28 send `Mcp-Method` and `Mcp-Name` headers, so a tunnel or WAF rule can rate-limit their `tools/call` requests to `agent_message` without reading request bodies. Apps on the older handshake send neither header, so such a rule does not cover them.
- `shared_chats` shares a chat with every chat on every channel. Use it with the connector only when every chat on the agent is your own.

To let other tools observe or wake the agent rather than talk to it, see the [external control surface](external-control-surface.md).

## What the agent sees

One `<channel source="connector">` event per message, with `chat_id` (one per paired person), `message_id`, `user_id`, `user` (the pairing name), `ts` and `via`. The agent answers with the `reply` tool, which returns `sent` when the person is waiting and `queued` otherwise. Its `files` takes absolute paths; the trusted server stores each file and the person receives a download link under the reply. Admission is the pairing on the host; there is no credential to set up in the agent.
