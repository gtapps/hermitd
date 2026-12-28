### Fixed

- An agent that went back to an older version and upgraded again skipped every upgrade step it had finished the first time, yet reported the upgrade as finished. It now runs the steps of each version above the one it went back to. An upgrade question that is still open is not asked twice.
