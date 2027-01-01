### Fixed

- The nightly memory clean-up was skipped for the whole night when someone wrote to the agent in the two hours before it. It now waits for two quiet hours and runs then, or after 23 hours if the agent is never quiet that long. Agents with skipped nights start working through their backlog, which uses more tokens for some nights, limited per night by the estimate in `knowledge.dream_max_budget_usd`.
