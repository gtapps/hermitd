// Template-skill sync test. (bun test port of test-template-skill-sync.sh)
//
// Asserts every top-level key in state-templates/config.json.template appears
// somewhere in skills/hatch/SKILL.md. Hatch overlays operator choices onto the
// template; if a new field is added to the template but never referenced in
// hatch's text, Quick mode silently drops it from operator configs.
//
// Scope: monorepo-internal only. Verifies that two of OUR shipping files stay
// in sync with each other. Does NOT enforce a schema on operator-owned
// .hermit/config.json — operators can add custom keys, remove
// fields, or hand-edit anytime. The test never reads operator state.
//
// Usage: bun run test hermitd -- tests/template-skill-sync.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ROOT } from './helpers/run';
import { SETTINGS } from '../scripts/lib/settings/registry';
import { TABLE } from '../scripts/lib/config-read';

const TEMPLATE_PATH = path.join(PLUGIN_ROOT, 'state-templates', 'config.json.template');
const SKILL_PATH = path.join(PLUGIN_ROOT, 'skills', 'hatch', 'SKILL.md');
const DENY_PATTERNS_PATH = path.join(PLUGIN_ROOT, 'state-templates', 'deny-patterns.json');
const WORKTREEINCLUDE_PATH = path.join(PLUGIN_ROOT, 'state-templates', 'WORKTREEINCLUDE-APPEND.txt');

test('template file exists', () => {
  expect(fs.existsSync(TEMPLATE_PATH)).toBe(true);
});

test('skill file exists', () => {
  expect(fs.existsSync(SKILL_PATH)).toBe(true);
});

// Extract top-level keys from the template (bash used a python3 JSON walk).
let templateKeys: string[] = [];
try {
  templateKeys = Object.keys(JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf-8')));
} catch {
  // Leave empty — the guard test below fails loud.
}

test('could parse top-level keys from template', () => {
  expect(templateKeys.length).toBeGreaterThan(0);
});

const skillContent = fs.readFileSync(SKILL_PATH, 'utf-8');

// For each top-level key, assert it appears at least once in the skill text.
// We check for the bare key name — if the skill mentions it (in the overlay
// table, in prose, in code blocks), the key is "known" to hatch.
describe('hatch SKILL.md references every template key', () => {
  for (const key of templateKeys) {
    test(`skill references key '${key}' from template`, () => {
      expect(skillContent).toContain(key);
    });
  }
});

// -------------------------------------------------------
// Nested artifacts.* keys are code defaults, not template keys, so this
// catches a key like `publish_authorized` going unreferenced anywhere an operator
// would find it.
// -------------------------------------------------------
describe('nested artifacts.* keys are referenced in operator-facing docs', () => {
  const HERMIT_SETTINGS_DIR = path.join(PLUGIN_ROOT, 'skills', 'hermit-settings');
  const ARTIFACTS_DOC_PATH = path.join(PLUGIN_ROOT, 'docs', 'artifacts.md');

  const spec = TABLE.artifacts;
  const artifactsKeys = spec.kind === 'shape' ? Object.keys(spec.sub) : [];

  test('could read artifacts keys from the defaults table', () => {
    expect(artifactsKeys.length).toBeGreaterThan(0);
  });

  const hermitSettingsContent = ['SKILL.md', 'decisions.md'].map(f => fs.readFileSync(path.join(HERMIT_SETTINGS_DIR, f), 'utf-8')).join('\n');
  const artifactsDocContent = fs.readFileSync(ARTIFACTS_DOC_PATH, 'utf-8');

  for (const key of artifactsKeys) {
    test(`config.artifacts.${key} is set through the hermit-settings skill`, () => {
      // A scalar is reached by its registry row; anything else by its own procedure text.
      expect(SETTINGS.some(s => s.path === `artifacts.${key}`) || hermitSettingsContent.includes(`artifacts.${key}`)).toBe(true);
    });

    test(`config.artifacts.${key} is referenced in docs/artifacts.md`, () => {
      expect(artifactsDocContent).toContain(`artifacts.${key}`);
    });
  }
});

describe('channel settings stay referenced in operator skills', () => {
  const VALIDATED_CHANNEL_KEYS = [
    'allowed_users', 'passive_chats', 'isolate_chats', 'log_chats',
    'shared_chats', 'operators', 'instructions', 'maintainer_channel_id', 'default_chat_id',
  ];
  const WIZARD_CHANNEL_KEYS = [
    'allowed_users', 'shared_chats',
    'passive_chats', 'operators', 'channels.primary',
  ];
  const validator = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'validate-config.ts'), 'utf8');
  const settings = fs.readFileSync(path.join(PLUGIN_ROOT, 'skills', 'hermit-settings', 'channels.md'), 'utf8');
  const wizard = ['SKILL.md', 'references/access.md', 'references/group-enrollment.md']
    .map((f) => fs.readFileSync(path.join(PLUGIN_ROOT, 'skills', 'channel-setup', f), 'utf8')).join('\n');

  for (const key of VALIDATED_CHANNEL_KEYS) {
    test(`validator references channel key '${key}' as a quoted or dotted literal`, () => {
      expect(validator).toMatch(new RegExp(`['"]${key}['"]|\\.${key}\\b`));
    });
    // passive_chats has no hermit-settings edit path; validator and wizard checks still cover it.
    if (key !== 'passive_chats') {
      test(`hermit-settings references channel key '${key}'`, () => {
        expect(settings).toContain(key);
      });
    }
  }
  for (const key of WIZARD_CHANNEL_KEYS) {
    test(`channel-setup references wizard key '${key}'`, () => {
      expect(wizard).toContain(key);
    });
  }
});

// -------------------------------------------------------
// Deny-patterns template file referenced in hatch/SKILL.md
// -------------------------------------------------------
describe('deny-patterns template', () => {
  test('deny-patterns.json exists', () => {
    expect(fs.existsSync(DENY_PATTERNS_PATH)).toBe(true);
  });

  test('hatch/SKILL.md references deny-patterns.json', () => {
    expect(skillContent).toContain('deny-patterns.json');
  });
});

// -------------------------------------------------------
// .worktreeinclude template
// -------------------------------------------------------
describe('.worktreeinclude template', () => {
  test('WORKTREEINCLUDE-APPEND.txt exists', () => {
    expect(fs.existsSync(WORKTREEINCLUDE_PATH)).toBe(true);
  });

  test('hatch/SKILL.md references WORKTREEINCLUDE-APPEND.txt', () => {
    expect(skillContent).toContain('WORKTREEINCLUDE-APPEND.txt');
  });

  // config.json joined the allow-list once the dev hermit began reading
  // commands.* from the worktree copy. It is not an exception to the
  // safety-invariant below: state writes stay pinned to the main checkout by
  // cc-compat's pinnedRoot()/mainCheckoutStateDir(), and config.json carries no
  // credentials (channel tokens live outside it). The invariant that matters —
  // no runtime state, no session history, no ledgers — is asserted directly.
  // Read inside the tests, not at describe-registration time: a missing template
  // must fail the existence test above with its own message, not throw while the
  // file is still being collected and take every test in this file with it.
  const effectivePaths = () => fs.readFileSync(WORKTREEINCLUDE_PATH, 'utf-8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  // The voice file is gitignored, so a worktree gets no copy from git — without
  // this entry a worktree session would silently lose the hermit's voice.
  test('template contains exactly the five allowed paths', () => {
    expect(effectivePaths()).toEqual([
      '.hermit/OPERATOR.md',
      '.hermit/config.json',
      '.hermit/bin/hermitd-run',
      '.hermit/compiled/',
      '.claude/output-styles/hermit-voice.md',
    ]);
  });

  // bin/hermitd-run is the one executable in the block; the resident prompt
  // commands need it at the relative path inside a worktree. The rest of bin/
  // are lifecycle wrappers (start/stop/update/docker) that act on the main
  // hermit; a worktree copy of those is a footgun, so the whole dir must not
  // creep in.
  test('safety-invariant: only hermitd-run from bin/, never the whole dir', () => {
    const binEntries = effectivePaths().filter((e) => e.includes('/bin'));
    expect(binEntries).toEqual(['.hermit/bin/hermitd-run']);
  });

  test('safety-invariant: no runtime state, sessions, ledgers or channel data', () => {
    const forbidden = ['state/', 'sessions/', 'proposals/', 'raw/', 'cost-log', '.jsonl', '.db'];
    for (const entry of effectivePaths()) {
      for (const f of forbidden) expect(entry).not.toContain(f);
    }
  });
});

// -------------------------------------------------------
// hatch no longer restates the allow-list — apply-settings.ts owns it, and hatch
// reaches it through permissions-plan / permissions-sync. There is no second copy
// to keep in sync; tests/apply-settings-permissions.test.ts covers the behavior.
// -------------------------------------------------------
describe('hatch permission delegation', () => {
  test('hatch/SKILL.md carries no copied allow-list JSON block', () => {
    const allowBlocks: unknown[] = [];
    for (const block of skillContent.matchAll(/```json\n([\s\S]*?)```/g)) {
      let parsed: any;
      try {
        parsed = JSON.parse(block[1]);
      } catch {
        continue; // non-JSON or unrelated block — keep scanning
      }
      // Collect, never assert inside the loop: an expect() thrown here would be
      // caught by the parse guard above and silently pass the test.
      if (parsed?.permissions?.allow) allowBlocks.push(parsed.permissions.allow);
    }
    expect(allowBlocks).toEqual([]);
  });

  test('hatch/SKILL.md Step 8 delegates to the permissions verbs', () => {
    expect(skillContent).toContain('permissions-plan');
    expect(skillContent).toContain('permissions-sync');
  });
});

// -------------------------------------------------------
// Routine model defaults
// -------------------------------------------------------
describe('routine model defaults', () => {
  let routines: any[] = [];
  try {
    routines = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf-8')).routines || [];
  } catch {}

  test('doctor has model: haiku', () => {
    const entry = routines.find((r: any) => r.id === 'hermitd:doctor');
    expect(entry).toBeTruthy();
    expect(entry.model).toBe('haiku');
  });

  test('no other default routine carries a model field', () => {
    const ALLOWED_WITH_MODEL = new Set(['daily-auto-close', 'hermitd:doctor', 'hermitd:dream', 'hermitd:maintenance']);
    const withModel = routines.filter((r: any) => !ALLOWED_WITH_MODEL.has(r.id) && r.model !== undefined);
    expect(withModel).toEqual([]);
  });
});

describe('hatch branch handoff', () => {
  const beforeWrite = skillContent.slice(0, skillContent.indexOf('### 5. Write config.json'));
  for (const mode of ['quick', 'advanced']) {
    test(`${mode} uses the shared deployment question and returns to the config writer`, () => {
      expect(beforeWrite).toContain('${CLAUDE_SKILL_DIR}/' + mode + '.md');
      const branch = fs.readFileSync(path.join(path.dirname(SKILL_PATH), mode + '.md'), 'utf8');
      expect(beforeWrite).toContain('header: "Deployment"');
      expect(branch).toContain('shared Deployment question');
      expect(branch).toContain('Return to Step 5');
      expect(branch).not.toContain('/scripts/hatch-config.ts');
    });
  }

  test('re-init stays Advanced and Quick collects team approvals before the fresh write', () => {
    expect(beforeWrite).toMatch(/is_reinit == true[^\n]*run Advanced/);
    const quick = fs.readFileSync(path.join(path.dirname(SKILL_PATH), 'quick.md'), 'utf8');
    expect(quick).toMatch(/is_reinit` is `false`/);
    expect(quick).toContain('"approvals":"team"');
    expect(quick).toContain('OPERATOR-QUESTIONS.md');
  });

  test('keeping an existing profile still takes Quick through voice adoption', () => {
    const guard = skillContent.split('**Existing OPERATOR.md guard')[1]!.split('#### Phase 1')[0]!;
    expect(guard).toMatch(/operator_existed[\s\S]*OPERATOR\.md\.bak/);
    expect(guard).toContain('If no, keep `OPERATOR.md` untouched');
    expect(guard).toContain('Advanced skips Step 5a');
    expect(guard).toContain('Quick goes directly to Phase 4b, then Step 7');
    expect(skillContent).toMatch(/#### Phase 4b[\s\S]*hermit-voice\.md[\s\S]*Otherwise use \*\*Default\*\* for Quick/);
  });
});
