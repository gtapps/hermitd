### Fixed

- `task note` and the other task commands that read text no longer wait forever when no text is piped in, which could stall the agent for two minutes. After 3 seconds they stop, save nothing and say how to pass the text. A slow pipe still works.
