/** The settings only someone with a right may change, and that right (lib/access.ts). Each entry covers everything under it. */
export const PROTECTED_PATHS: Readonly<Record<string, string>> = {
  permission_mode: 'security:permission-mode',
  script_review: 'security:permission-rules',
  env: 'security:credentials',
  auth_mode: 'security:credentials',
  accounts: 'security:credentials',
  remote: 'security:credentials',
  remote_environments: 'security:credentials',
  'docker.git_identity_mount': 'security:credentials',
  'docker.security': 'security:isolation',
  'docker.fleet_mesh': 'security:isolation',
  // Who may do what and where messages go.
  groups: 'grants:manage',
  grants: 'grants:manage',
  chat_grants: 'grants:manage',
  skill_actions: 'grants:manage',
  routes: 'settings:routes',
  send: 'settings:routes',
  dashboard_detail: 'settings:routes',
  monitors: 'watch:manage-any',
  chat_commands: 'code:commands',
  'doctor.checks': 'code:scripts',
  agent_name: 'settings:change',
  boot_skill: 'settings:change',
  shutdown_skill: 'settings:change',
  backup: 'settings:change',
  'knowledge.channel_log_retention_days': 'settings:change',
  'knowledge.channel_log_enabled': 'settings:change',
  routine_interrupt_notice_days: 'settings:change',
  chrome: 'settings:change',
  browser: 'settings:change',
  transcription: 'settings:change',
  'voice.prose': 'settings:instructions',
  'telemetry_export.enabled': 'settings:change',
  'telemetry_export.destination': 'settings:change',
  'telemetry_export.redact_operator_text': 'settings:change',
  'artifacts.dashboard': 'settings:change',
  'artifacts.delivery': 'settings:change',
  'artifacts.backend': 'settings:change',
  'docker.packages': 'settings:change',
  'docker.recommended_plugins': 'settings:change',
  'channels.primary': 'settings:routes',
  'channels.<name>.operators': 'grants:manage',
  'channels.<name>.allowed_users': 'access:allowed-users',
  'channels.<name>.isolate_chats': 'access:share-history',
  'channels.<name>.shared_chats': 'access:share-history',
  'channels.<name>.unsearchable_chats': 'access:share-history',
  'channels.<name>.passive_chats': 'chat:listen-any',
  'channels.<name>.instructions': 'chat:instructions-any',
  'channels.<name>.send_script': 'code:send-script',
  'channels.<name>.state_dir': 'security:credentials',
  'channels.<name>.log_chats': 'settings:change',
  'channels.<name>.format': 'settings:change',
  'channels.<name>.marketplace': 'settings:change',
  'channels.<name>.enabled': 'settings:change',
  'channels.<name>.plugin': 'settings:change',
  'channels.<name>.attributes': 'settings:change',
};

const ROWS = Object.entries(PROTECTED_PATHS).map(([name, right]) => ({ keys: name.split('.'), right }));
const matches = (keys: string[], dotted: string[]) => keys.every((key, i) => key === dotted[i] || (key === '<name>' && dotted[i] !== undefined));

/** The right a write of `dotted` takes, or null for a setting anyone may ask for. */
export function rightForPath(dotted: string): string | null {
  const parts = dotted.split('.');
  return ROWS.find(({ keys }) => matches(keys, parts))?.right ?? null;
}

/** Every right a write that replaces `dotted` whole could take; all of them without one. */
export function rightsUnder(dotted?: string): string[] {
  const parts = dotted?.split('.') ?? [];
  return [...new Set(ROWS.filter(({ keys }) => parts.every((part, i) => keys[i] === part || keys[i] === '<name>')).map(({ right }) => right))];
}
