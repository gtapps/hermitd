import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { AUTOMODE_SETTINGS_ALLOW_ENTRY } from '../scripts/lib/settings/automode-entries';

const ROOT = path.resolve(import.meta.dir, '..');
const FORMS = ['.hermit/bin/hermitd-run settings-edit .hermit/config.json ', '.hermit/bin/hermitd-run channel-access .hermit '];

// Auto mode refuses a setting saved through any other command, so skills teach the ones its policy names.
test('skills and agents save settings with the commands the auto mode policy allows', () => {
  for (const form of FORMS) expect(AUTOMODE_SETTINGS_ALLOW_ENTRY).toContain(form);
  const wrong: string[] = [];
  for (const file of new Bun.Glob('{skills,agents}/**/*.md').scanSync({ cwd: ROOT })) {
    // First setup, where .hermit/bin may not exist yet.
    if (file.startsWith('skills/hatch/')) continue;
    for (const [i, line] of fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').entries()) {
      // Reading the history saves nothing.
      const byPath = /scripts\/(?:settings-edit|channel-access)\.ts\b(?!"? \S+ history\b)/.test(line);
      const otherTarget = /hermitd-run (?:settings-edit (?!\.hermit\/config\.json\b)|channel-access (?!\.hermit[ `]))/.test(line);
      if (byPath || otherTarget) wrong.push(`${file}:${i + 1}`);
    }
  }
  expect(wrong).toEqual([]);
});
