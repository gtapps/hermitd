/** Files under .hermit whose shell writes only someone with a right may make; an upgrade keeps the operator's copy. */
export const PROTECTED_FILES = [
  'config.json', 'claude-settings.json', 'resident-prompt.md', 'helper-prompt.md',
  'state/helper-system-prompt.md', 'state/helper-settings.json', 'state/resident-system-prompt.md', 'state/elicitation-armed.json',
  // Script pins (lib/script-pins.ts): which gate and send script text was reviewed.
  'state/script-pins.json', 'state/script-review-ticket.json',
  'state/evolve-config-snapshot.json',
];

/** Folders under .hermit whose every file is guarded the same way: what an upgrade restores from. */
export const PROTECTED_FOLDERS = ['state/upgrade/'];

/** The right a hand edit of each file takes. A protected file or folder with none is written only by the agent's own commands. */
export const FILE_RIGHTS: Readonly<Record<string, string>> = {
  'claude-settings.json': 'agent_rules',
  'resident-prompt.md': 'settings_manage',
  'helper-prompt.md': 'settings_manage',
  'INSTRUCTIONS.md': 'settings_manage',
  'TASKS.md': 'routine_global',
};
