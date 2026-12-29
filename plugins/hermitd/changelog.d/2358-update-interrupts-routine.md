### Fixed

- A routine interrupted by `hermitd update` gets one retry within six hours. Set `retry_after_crash: false` for work that cannot safely resume. The agent reports the interruption instead of repeating it.
