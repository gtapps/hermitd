# Company Contact Guide

This guide is for the person in a company who uses the agent every day and speaks for it there. Whoever runs the host is the owner, and may be someone else.

Use the chat where you met the agent. To interrupt work, go to [Pause](#pause). If the agent is waiting for an answer, see [Approve](#approve).

## Talk

Say what you want in your own language, and the agent answers in it. In a group, mention the agent so it gets your message. If you only want a draft, say so. For example, “Draft a reply to the supplier and show me before sending.”

When you take over an existing agent, ask “What are you watching for me, what’s still running, and what needs my answer?” Ask whoever set it up which chat to use for private requests, who can approve actions and where alerts go.

## Approve

The agent can do work its settings already allow without asking each time. Check what kind of question you received.

- **A proposal** asks whether to go ahead. If you have authority to decide, reply in the same chat with your answer. Yes lets work start. No declines it. To think it over, leave it unanswered. Name the proposal or include its ID if several are open.
- **A permission prompt** asks whether a particular tool may run. Check the action and its target before choosing Allow or Deny. A yes to a proposal leaves this check in place. The person who receives the prompt may be someone else.

Ask for the result if you need to know whether the work succeeded. See [who can decide](access-model.md#proposal-consent) for shared chats.

## Pause

Send the command as a message on its own. Include the agent's mention if the chat requires one. Use a chat where you have [control access](access-model.md#control-commands).

| What you want | What to send |
|---|---|
| Pause the agent across chats | `!pause` or `!stop` |
| Lift the pause | `!resume` |
| Interrupt the current turn without changing the pause | `!cancel` |
| Check the agent's state | `!status` |

Once the pause takes effect, it blocks new tool calls except chat replies and push notifications. Work can finish before the command arrives. An open permission prompt can delay delivery, so deny the action there if you want to prevent it. Neither pause nor cancel undoes completed work. Check the response before assuming the agent stopped.

## Spend

The agent estimates AI usage. On a subscription the dollar figures are estimates, not your bill. If a budget is set, the agent checks it at the end of a turn. It can warn at 80% and alert or pause at 100%, so spending can exceed the limit. A separate technical contact may receive those alerts.

## Who to call

If the agent goes quiet or you cannot confirm a pause, contact whoever set it up. Tell them which chat you used, when you sent the message and what reply you saw. Leave out passwords, tokens and private documents.

See [What the Agent Can and Cannot Do](what-the-agent-can-do.md) for the limits of these protections.
