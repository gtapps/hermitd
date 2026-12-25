### Fixed

- The worktree guard let an edit reach the main checkout through a link outside the worktree. It now follows the link and blocks the edit. A path typed inside the worktree is still allowed when a link there leads to main, such as a shared `.env`.
