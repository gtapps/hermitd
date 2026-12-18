import { describe, expect, test } from 'bun:test';
import { PROTECTED_PATHS, askPathRegex } from '../scripts/lib/settings/protected-paths';
import { AUTOMODE_SOFT_DENY_ENTRY } from '../scripts/lib/settings/automode-entries';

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
  'channels.<name>.members_only',
  'channels.<name>.shared_chats',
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
  'artifacts.publish_authorized',
  'artifacts.backend',
  'docker.git_identity_mount',
  'docker.security',
  'docker.packages',
  'docker.recommended_plugins',
  'docker.fleet_mesh', 'browser',
  'transcription',
  'script_review',
  'doctor.checks',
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
