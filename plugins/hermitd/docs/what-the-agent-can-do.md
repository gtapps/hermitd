# What the Agent Can and Cannot Do

What the agent can do depends on the files, accounts and tools it can reach and the permission rules in effect. Before handing over sensitive work, ask whoever set it up which accounts it uses and who else can ask it to use them.

## Always true

Permission rules cover the actions they match. For example, the Standard [permission rules](../state-templates/deny-patterns.json) block some forms of bulk file deletion, and only [people the lab named](security.md#host-commands) can have the agent push to the main branch of a shared code repository. The Hardened profile blocks those matching pushes for everyone. Other commands or tools can have the same effect. Running in Docker alone gives you no guarantee that every deletion is blocked or every push is checked.

## How it normally works

- Ask for a draft or a plan if you want to review it first. The agent can act on requests and scheduled work within its permissions. [Approving a proposal](company-contact-guide.md#approve) lets the agent start work. A separate permission prompt may still appear.
- Ask for work that repeats in your own words, such as “every Friday, post a summary here”. The agent sets it up and says when it comes.
- To have it look after something, say so, such as “handle our supplier quotes”. The agent shows how it will do it and starts after a yes from someone who decides jobs. See [how a job works](build-your-agent.md#build-a-job-for-a-client).
- Ask “What are you watching for me?” to check routines, active watches and standing instructions. To change one, name it and ask whether the change survives a restart. To interrupt the whole agent, see [Pause](company-contact-guide.md#pause).
- Say “from now on” or the equivalent in your language to request a lasting change. A complaint alone may be remembered without changing how the agent works.
- [Budget alerts](company-contact-guide.md#spend) can warn you or trigger a pause after a turn.

## Honest limits

- A request to show a draft depends on the agent following instructions. For an enforceable limit, restrict the account or tool itself, for example by giving it read-only access.
- The answers you approve for a job are instructions too, not a lock. If it sends or spends without asking each time, ask whoever set it up which limit stops it.
- The agent can generally read accessible files and reach the internet. Ask about [network restrictions](docker-security.md) if you need to limit outbound connections.
- Separate chats can share the agent's working context and connected accounts. A private conversation alone does not isolate sensitive work. Ask about [separate agents and accounts](access-model.md#connections) before sharing confidential material.

Whoever manages the installation can check the [security guide](security.md) against the actual settings and permissions.
