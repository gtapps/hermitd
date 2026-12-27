/** The settings only someone with a right may change, and that right (lib/access.ts). Each entry covers everything under it. */
export const PROTECTED_PATHS: Readonly<Record<string, string>> = {
  permission_mode: 'permission-mode',
  approvals: 'agent_rules',
  unattended_prompts: 'agent_rules',
  script_review: 'agent_rules',
  env: 'credentials_manage',
  auth_mode: 'credentials_manage',
  accounts: 'credentials_manage',
  remote: 'credentials_manage',
  remote_environments: 'credentials_manage',
  'docker.git_identity_mount': 'credentials_manage',
  'docker.security': 'isolation_manage',
  'docker.fleet_mesh': 'isolation_manage',
  // Who may do what and where messages go.
  groups: 'grants_manage',
  grants: 'grants_manage',
  chat_grants: 'grants_manage',
  skill_actions: 'grants_manage',
  routes: 'routes_manage',
  send: 'routes_manage',
  approval_chat: 'routes_manage',
  dashboard_detail: 'routes_manage',
  monitors: 'watch_global',
  chat_commands: 'command_manage',
  'doctor.checks': 'script_manage',
  agent_name: 'settings_manage',
  boot_skill: 'settings_manage',
  shutdown_skill: 'settings_manage',
  backup: 'settings_manage',
  chrome: 'settings_manage',
  browser: 'settings_manage',
  transcription: 'settings_manage',
  'voice.prose': 'settings_manage',
  'telemetry_export.enabled': 'settings_manage',
  'telemetry_export.destination': 'settings_manage',
  'telemetry_export.redact_operator_text': 'settings_manage',
  'artifacts.dashboard': 'settings_manage',
  'artifacts.delivery': 'settings_manage',
  'artifacts.backend': 'settings_manage',
  'docker.packages': 'settings_manage',
  'docker.recommended_plugins': 'settings_manage',
  'channels.primary': 'routes_manage',
  'channels.<name>.operators': 'grants_manage',
  'channels.<name>.allowed_users': 'channel_access',
  'channels.<name>.isolate_chats': 'share_chat',
  'channels.<name>.shared_chats': 'share_chat',
  'channels.<name>.unsearchable_chats': 'share_chat',
  'channels.<name>.passive_chats': 'chat_behavior',
  'channels.<name>.instructions': 'chat_instructions',
  'channels.<name>.send_script': 'send_script_manage',
  'channels.<name>.state_dir': 'credentials_manage',
  'channels.<name>.format': 'settings_manage',
  'channels.<name>.marketplace': 'settings_manage',
  'channels.<name>.enabled': 'settings_manage',
  'channels.<name>.plugin': 'settings_manage',
  'channels.<name>.attributes': 'settings_manage',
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
