### Added

- Optional outside alarm for tmux and Docker agents. The watchdog calls an address while the agent is running so another machine can warn when calls stop. Off until you set `watchdog.ping_url_env` because the address is a secret.
