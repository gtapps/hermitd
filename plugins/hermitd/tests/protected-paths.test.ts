import { describe, expect, test } from 'bun:test';
import { PROTECTED_PATHS, askPathRegex } from '../scripts/lib/settings/protected-paths';
import { SETTLED_KEYS } from '../scripts/lib/config-read';
import { AUTOMODE_SOFT_DENY_ENTRY } from '../scripts/lib/settings/automode-entries';

// Settings with no protected path at or under them. A new top-level setting belongs here or in PROTECTED_PATHS.
const OPEN_KEYS = [
  '_hermit_versions', 'language', 'timezone', 'escalation', 'model', 'effort', 'delegation',
  'tmux_session_name', 'auto_session', 'always_on', 'push_notifications', 'ask_gate', 'worktree_gate',
  'channel_mcp_gate', 'notices', 'routine_max_lateness_minutes', 'routines', 'scheduled_checks', 'tasks',
  'heartbeat', 'quality_gate', 'knowledge', 'watchdog', 'budget', 'channel_recovery', 'context_hygiene',
  'skills', 'reflection', 'routine_wake_lint', 'storage_drift',
];

const EXPECTED_PATHS = [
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
  'groups',
  'grants',
  'chat_grants',
  'routes',
  'send',
  'approval_chat',
  'dashboard_detail',
  'skill_actions',
];

describe('protected settings paths', () => {
  test('both transcription leaves require the settings gate', () => {
    expect(askPathRegex().test('transcription.enabled')).toBe(true);
    expect(askPathRegex().test('transcription.echo')).toBe(true);
  });
  test('browser launch settings require the settings gate', () => {
    expect(askPathRegex().test('browser.software_webgl')).toBe(true);
    expect(askPathRegex().test('browser.chrome_args')).toBe(true);
    expect(askPathRegex().test('browser.executable_path')).toBe(true);
  });
  test('named remote environments require the settings gate', () => {
    expect(askPathRegex().test('remote_environments.laptop.local')).toBe(true);
  });
  test('routine prechecks are guarded by their script pin, not the settings gate', () => {
    expect(askPathRegex().test('routines.0.precheck')).toBe(false);
    expect(askPathRegex().test('script_review.model')).toBe(true);
  });
  test('the protected surface stays complete', () => {
    expect(PROTECTED_PATHS).toEqual(EXPECTED_PATHS);
  });
  test('every top-level setting is protected, partly protected or listed as open', () => {
    const open = SETTLED_KEYS.filter(key => !PROTECTED_PATHS.some(path => path === key || path.startsWith(`${key}.`)));
    expect(open).toEqual(OPEN_KEYS);
  });
  test('every path is gated and named by the classifier', () => {
    for (const path of PROTECTED_PATHS) {
      expect(askPathRegex().test(path.replace('<name>', 'discord').replace('<n>', '0'))).toBe(true);
      expect(AUTOMODE_SOFT_DENY_ENTRY).toContain(path.split('.').at(-1)!);
    }
    for (const path of ['model', 'heartbeat.every']) {
      expect(askPathRegex().test(path)).toBe(false);
      expect(AUTOMODE_SOFT_DENY_ENTRY).not.toContain(path);
    }
  });
});
