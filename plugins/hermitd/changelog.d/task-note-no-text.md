### Fixed

- `task note` and the other task commands that read text no longer wait forever when the agent runs them without piping any in, which could stall it for two minutes. After 3 seconds they stop, save nothing and say how to pass the text. A slow pipe still works.
