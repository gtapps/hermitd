### Fixed

- A `null` entry in `routines` or `monitors`, or a routine `schedule` that is not text, crashed the settings check. No setting could be changed, and `/hermitd:hermit-doctor` showed only the crash. The check now names the list and the position, other settings can be changed, and `unset`, such as `unset routines.0`, removes the entry.
- One clear message for text, a number or a list in place of a routine or watch, instead of one for each missing field.
- `unset` on a list entry was refused when a later entry in that list already had an error.
