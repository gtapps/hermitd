### Fixed

- An agent that went back to an older version and upgraded again skipped every upgrade step it had finished the first time, yet reported the upgrade as finished. It now runs the steps of each version above the one it went back to. An upgrade question that is still open is not asked twice.
- That second upgrade left hermitd's old permission prompts in place, lost the host commands the first one had kept open to members, and left backups off that nobody had turned off.
- An upgrade question that stayed open while 20 later upgrades ran could no longer be answered.
