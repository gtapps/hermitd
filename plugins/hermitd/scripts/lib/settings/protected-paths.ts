/** Settings requiring native permission or classifier review. */
export const PROTECTED_PATHS: readonly string[] = [
  'permission_mode',
  'approvals',
  'approval_chats',
  'enroll_chats',
  'unattended_prompts',
  'operator_profile',
  'agent_name',
  'env',
  'monitors',
  'chat_commands',
  'boot_skill',
  'shutdown_skill',
  'backup',
  'remote',
  'remote_environments',
  'accounts',
  'chrome',
  'auth_mode',
  'voice.prose',
  'channels.primary',
  'channels.<name>.allowed_users',
  'channels.<name>.default_chat_id',
  'channels.<name>.maintainer_channel_id',
  'channels.<name>.isolate_chats',
  'channels.<name>.shared_chats',
  'channels.<name>.unsearchable_chats',
  'channels.<name>.operators',
  'channels.<name>.proposal_deciders',
  'channels.<name>.passive_chats',
  'channels.<name>.instructions',
  'channels.<name>.format',
  'channels.<name>.state_dir',
  'channels.<name>.marketplace',
  'channels.<name>.enabled',
  'channels.<name>.plugin',
  'channels.<name>.send_script',
  'channels.<name>.attributes',
  'telemetry_export.enabled',
  'telemetry_export.destination',
  'telemetry_export.redact_operator_text',
  'artifacts.dashboard',
  'artifacts.delivery',
  'artifacts.backend',
  'docker.git_identity_mount',
  'docker.security',
  'docker.packages',
  'docker.recommended_plugins',
  'docker.fleet_mesh', 'browser',
  'transcription',
  'script_review',
  'doctor.checks',
  // Who may do what and where messages go (lib/access.ts).
  'groups',
  'grants',
  'chat_grants',
  'routes',
  'send',
  'approval_chat',
  'dashboard_detail',
  'skill_actions',
];

/** Channel selection and routine leaves match exactly; other entries protect subtrees. */
export function askPathRegex(): RegExp {
  return new RegExp(PROTECTED_PATHS.map(path => {
    const pattern = path.split('.').map(segment => {
      if (segment === '<name>') return '[^.]+';
      if (segment === '<n>') return '\\d+';
      return segment;
    }).join('\\.');
    const exact = path === 'channels.primary';
    return `^${pattern}${exact ? '' : '(\\..+)?'}$`;
  }).join('|'));
}

export function askListSentence(): string {
  return PROTECTED_PATHS.join(', ');
}
