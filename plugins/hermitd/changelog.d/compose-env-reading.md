### Changed
- `hermitd start`, `restart`, `update` and `approve` check that mounted channel folders are real folders or links to one inside the project. If not, they stop and name the link to replace.
