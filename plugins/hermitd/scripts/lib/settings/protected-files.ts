/** Files under .hermit whose shell writes only someone with a right may make; an upgrade keeps the operator's copy. */
export const PROTECTED_FILES = [
  'config.json', 'claude-settings.json', 'resident-prompt.md', 'helper-prompt.md',
  'state/helper-system-prompt.md', 'state/helper-settings.json', 'state/remote-control-settings.json', 'state/resident-system-prompt.md', 'state/elicitation-armed.json',
  // Script pins (lib/script-pins.ts): which script and watch text was reviewed.
  'state/script-pins.json', 'state/watch-pins-adopted.json',
  'state/evolve-config-snapshot.json',
];

/** Folders under .hermit whose every file is guarded the same way: what an upgrade restores from, and the reviews in flight. */
export const PROTECTED_FOLDERS = ['state/upgrade/', 'state/script-review-tickets/'];

/** The right a hand edit of each file takes. A protected file or folder with none is written only by the agent's own commands. */
export const FILE_RIGHTS: Readonly<Record<string, string>> = {
  'claude-settings.json': 'security:permission-rules',
  'resident-prompt.md': 'settings:instructions',
  'helper-prompt.md': 'settings:instructions',
  'INSTRUCTIONS.md': 'settings:instructions',
  'TASKS.md': 'routine:manage-any',
};
