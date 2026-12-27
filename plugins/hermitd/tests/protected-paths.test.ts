import { describe, expect, test } from 'bun:test';
import { PROTECTED_PATHS, rightForPath, rightsUnder } from '../scripts/lib/settings/protected-paths';
import { SETTLED_KEYS } from '../scripts/lib/config-read';
import { ACTIONS } from '../scripts/lib/access';

// Settings with no protected path at or under them. A new top-level setting belongs here or in PROTECTED_PATHS.
const OPEN_KEYS = [
  '_hermit_versions', 'language', 'timezone', 'escalation', 'model', 'effort', 'delegation',
  'tmux_session_name', 'auto_session', 'always_on', 'push_notifications', 'ask_gate', 'worktree_gate',
  'channel_mcp_gate', 'notices', 'routine_max_lateness_minutes', 'routines', 'scheduled_checks', 'tasks',
  'heartbeat', 'quality_gate', 'knowledge', 'watchdog', 'budget', 'channel_recovery', 'context_hygiene',
  'skills', 'reflection', 'routine_wake_lint', 'storage_drift',
];

// Who may change each setting. Moving one here is a decision about who gets a right, so the table is pinned whole.
const EXPECTED_PATHS = {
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

describe('protected settings paths', () => {
  test('a leaf under a protected path takes its right', () => {
    expect(rightForPath('transcription.enabled')).toBe('settings_manage');
    expect(rightForPath('browser.executable_path')).toBe('settings_manage');
    expect(rightForPath('remote_environments.laptop.local')).toBe('credentials_manage');
    expect(rightForPath('script_review.model')).toBe('agent_rules');
    expect(rightForPath('docker.security.network')).toBe('isolation_manage');
  });
  test('routine prechecks are guarded by their script pin, not the settings gate', () => {
    expect(rightForPath('routines.0.precheck')).toBeNull();
  });
  test('each protected path keeps its right, and each right is an action a lab can grant', () => {
    expect(PROTECTED_PATHS).toEqual(EXPECTED_PATHS);
    for (const [path, right] of Object.entries(PROTECTED_PATHS)) {
      expect(rightForPath(path.replace('<name>', 'discord'))).toBe(right);
      expect(ACTIONS.has(right)).toBe(true);
    }
    for (const path of ['model', 'heartbeat.every']) expect(rightForPath(path)).toBeNull();
  });
  test('replacing a parent takes every right under it', () => {
    expect(rightsUnder('docker').sort()).toEqual(['credentials_manage', 'isolation_manage', 'settings_manage']);
    expect(rightsUnder().sort()).toEqual([...new Set(Object.values(PROTECTED_PATHS))].sort());
  });
  test('every top-level setting is protected, partly protected or listed as open', () => {
    const open = SETTLED_KEYS.filter(key => !Object.keys(PROTECTED_PATHS).some(path => path === key || path.startsWith(`${key}.`)));
    expect(open).toEqual(OPEN_KEYS);
  });
});
