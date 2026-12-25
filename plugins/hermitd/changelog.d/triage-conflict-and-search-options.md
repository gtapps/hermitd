### Fixed

- `search` read `--chat <chat>` with a space, and any other option it does not know, as query text, so the filter was dropped without a word. It now returns `invalid_option` and names the options it takes.
