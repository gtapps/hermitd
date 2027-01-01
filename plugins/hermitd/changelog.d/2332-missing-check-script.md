### Fixed

- A routine whose check script (`precheck`) is missing or cannot run is named at the doctor's next run or when someone asks, even when the script worked recently; before, it could take up to three weeks
- A missing check script is recorded as `missing`, not `not-executable`
