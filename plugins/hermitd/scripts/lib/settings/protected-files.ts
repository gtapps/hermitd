/** Files under .hermit whose shell writes raise the native settings ask. */
export const PROTECTED_FILES = [
  'config.json', 'claude-settings.json', 'resident-prompt.md', 'helper-prompt.md',
  'state/helper-system-prompt.md', 'state/helper-settings.json', 'state/resident-system-prompt.md', 'state/elicitation-armed.json',
  // Script pins (lib/script-pins.ts): which gate and send script text was reviewed.
  'state/script-pins.json', 'state/script-review-ticket.json',
  'state/evolve-config-snapshot.json',
];

/** Folders under .hermit whose every file is guarded the same way: what an upgrade restores from. */
export const PROTECTED_FOLDERS = ['state/upgrade/'];
