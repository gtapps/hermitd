### Changed

- Four Claude Code questions no longer hold an always-on agent while chat messages wait. At a weekly usage limit it skips the options menu, choosing and buying nothing. A message that a safety check flags continues on the fallback model, unless `switchModelsOnFlag` is set in a Claude Code settings file. The fullscreen offer is marked as seen. A server in `.mcp.json` that nobody approved stays off for that start, and the start output names it and says how to approve it; bypass mode still starts it.
