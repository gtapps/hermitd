### Fixed

- An empty entry in `routines` or `monitors`, or one that is not an object, crashed the settings check. No setting could be changed, and `/hermitd:hermit-doctor` showed only the crash. The check now names the list and the position, other settings can be changed, and `unset`, such as `unset routines.0`, removes the entry. A routine `schedule` that is not text no longer crashes it either.
- `unset` on a list entry was refused when a later entry in that list already had an error.
