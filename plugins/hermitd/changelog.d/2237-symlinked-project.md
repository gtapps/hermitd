### Fixed

- Commands run from a link to the project folder. **Operator action required:** only if you use such a link and `hermitd update` still says "Nothing to update" or finds no running Docker agent: update the host plugin once from the real folder with `claude plugin update hermitd@hermitd --scope <scope>`, then run `hermitd update`. See [project folder reached through a link](docs/troubleshooting.md#project-folder-reached-through-a-link).
  - `hermitd update` said "Nothing to update" and left its record open.
  - On Docker, `update`, `status`, `doctor`, `stop`, `restart` and the other host commands missed an agent started from the other path, or worked on a new, empty one. They now use the path it was started from, also for a later `hermitd start`. Containers and volumes keep their names.
  - With two Docker agents running for one folder, commands name both and stop, instead of picking one. `hermitd stop` in the folder of one stops that one.
  - `/hermitd:docker-setup` did not find the memory Claude Code already had for the project.
- `hermitd update`, also with `--dry-run`, fails with a message when it cannot read the installed plugins, instead of reporting "Nothing to update".
