### Added

- A grant can name a connected tool: `"mcp__erp__pay_invoice": ["operators", "finance"]`, or `mcp__erp__*` for a whole server. Whoever is listed gets it at once, anyone else is refused and told who can ask, and a routine or watch needs its own name in the list. A tool no grant names stays open to everyone. See [connected tools](docs/security.md#connected-tools).
- The weekly doctor run reports a granted tool that no longer exists under that name.
