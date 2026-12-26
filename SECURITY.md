# Security

## Report a problem

Please do not open a public issue for a security problem. [Report it privately on GitHub](https://github.com/gtapps/hermitd/security/advisories/new).

These details help:

- The plugin and its version.
- The steps to make the problem happen.
- What someone could do with it.

Leave out tokens, passwords and private chat content.

## Versions

Fixes ship in a new release of the plugin. Before you report, [update](plugins/hermitd/docs/upgrading.md#one-command-recommended) and check that the problem is still there.

## What counts as a problem

The [threat model](plugins/hermitd/docs/security.md#threat-model) says what hermitd defends and which limits it accepts. For example, one agent serves all its chats, and everyone who can talk to it shares its context, tools and accounts. People who must not see each other's work need separate agents.
