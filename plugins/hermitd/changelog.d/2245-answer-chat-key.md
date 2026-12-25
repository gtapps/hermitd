### Fixed

- In a chat without task threads, the agent often built the wrong chat key when someone answered a waiting task, so the answer was refused. It now gets the exact chat and sender for that command.
