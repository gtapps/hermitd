import { describe, expect, test } from 'bun:test';
import { PROTECTED_PATHS, rightForPath, rightsUnder } from '../scripts/lib/settings/protected-paths';
import { SETTLED_KEYS } from '../scripts/lib/config-read';
import { ACTIONS } from '../scripts/lib/access';

// Settings with no protected path at or under them. A new top-level setting belongs here or in PROTECTED_PATHS.
const OPEN_KEYS = [
  '_hermit_versions', 'language', 'timezone', 'model', 'effort', 'delegation',
  'tmux_session_name', 'auto_session', 'always_on', 'push_notifications', 'ask_gate', 'worktree_gate',
  'channel_mcp_gate', 'notices', 'routine_max_lateness_minutes', 'routines', 'tasks',
  'heartbeat', 'quality_gate', 'watchdog', 'budget', 'channel_recovery', 'context_hygiene',
  'skills', 'reflection', 'routine_wake_lint', 'storage_drift',
];

// Who may change each setting. Moving one here is a decision about who gets a right, so the table is pinned whole.
const EXPECTED_PATHS = {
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

describe('protected settings paths', () => {
  test('a leaf under a protected path takes its right', () => {
    expect(rightForPath('transcription.enabled')).toBe('settings:change');
    expect(rightForPath('browser.executable_path')).toBe('settings:change');
    expect(rightForPath('remote_environments.laptop.local')).toBe('security:credentials');
    expect(rightForPath('script_review.model')).toBe('security:permission-rules');
    expect(rightForPath('docker.security.network')).toBe('security:isolation');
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
    expect(rightsUnder('docker').sort()).toEqual(['security:credentials', 'security:isolation', 'settings:change']);
    expect(rightsUnder().sort()).toEqual([...new Set(Object.values(PROTECTED_PATHS))].sort());
  });
  test('every top-level setting is protected, partly protected or listed as open', () => {
    const open = SETTLED_KEYS.filter(key => !Object.keys(PROTECTED_PATHS).some(path => path === key || path.startsWith(`${key}.`)));
    expect(open).toEqual(OPEN_KEYS);
  });
});
