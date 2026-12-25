import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { scriptDisposition } from '../../plugins/hermitd/scripts/evolve-steps';
import { changelogEntries, parseSteps, stepArgv } from '../../plugins/hermitd/scripts/lib/upgrade-steps';

const HOST_COMMAND = /\b(?:hermitd\s+(?:update|approve|restart|start|stop|setup|docker|doctor)|claude\s+update|docker\s+(?:compose|exec|build))\b/;
const ITEM_PREFIX = /^(?:\d+[.)]|[-+*])\s+/;
const HOST_MARKER = '**Operator action required:**';

function validGlob(glob: string): boolean {
  if (path.isAbsolute(glob) || glob.includes('\\') || glob.split('/').some(part => !part || part === '..' || part === '.')) return false;
  if ((glob.match(/\[/g)?.length ?? 0) !== (glob.match(/\]/g)?.length ?? 0)) return false;
  if ((glob.match(/\{/g)?.length ?? 0) !== (glob.match(/\}/g)?.length ?? 0)) return false;
  try { new Bun.Glob(glob); return true; } catch { return false; }
}

// A script step is judged against an empty project: the folder the lint runs from can hold an
// agent's config.json, and a migration that would change that file must not change the verdict.
let emptyProject: string | undefined;
const scratchProject = () => emptyProject ??= fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-lint-'));

export function lintEntries(plugin: string, changelog: string, released: ReadonlySet<string> = new Set()): string[] {
  const issues: string[] = [];
  for (const { version, text } of changelogEntries(changelog)) {
    if (released.has(version)) continue;
    const steps = parseSteps(plugin, version, text);
    if (/^### Upgrade Instructions\s*$/m.test(text) && !steps.length) {
      issues.push(`${plugin}@${version}: no upgrade instructions parsed`);
    }
    for (const step of steps) {
      const problem = (message: string) => issues.push(`${step.id}: ${message}`);
      if (step.tagged_script) {
        try {
          if (!step.run || !step.verify) throw new Error('missing run or verify');
          stepArgv(step.run);
          stepArgv(step.verify);
          if (plugin !== 'hermitd') problem('tagged script runs as prose');
          else if (scriptDisposition(scratchProject(), { ...step, plugin_root: scratchProject() }) === 'prose') {
            problem('script write requires the settings ask');
          }
        } catch { problem('tagged script requires allowlisted run and verify argv'); }
      }
      if (/^\s*touches:\s*$/m.test(step.text) || step.touches.some(glob => !validGlob(glob))) problem('invalid touches glob');
      let fence: string | undefined;
      for (const line of step.text.split('\n')) {
        const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
          if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
          continue;
        }
        if (marker) { fence = marker[1]; continue; }
        if (!/^\s*(?:run|verify|touches):/.test(line) &&
            /\bhermit\b/i.test(line.replace(/(`+).*?\1/g, ''))) problem('use agent in operator-facing prose');
        if (HOST_COMMAND.test(line) && !line.replace(ITEM_PREFIX, '').startsWith(HOST_MARKER)) {
          problem('host command needs an Operator action required line');
        }
      }
    }
  }
  return issues;
}

export function compareReleasedSteps(plugin: string, previous: string, current: string): string[] {
  const before = changelogEntries(previous).filter(entry => entry.version !== 'Unreleased');
  const currentEntries = new Map(changelogEntries(current).map(entry => [entry.version, entry.text]));
  const issues: string[] = [];
  for (const entry of before) {
    const old = parseSteps(plugin, entry.version, entry.text);
    const next = parseSteps(plugin, entry.version, currentEntries.get(entry.version) ?? '');
    const count = Math.max(old.length, next.length);
    for (let i = 0; i < count; i++) {
      if (old[i]?.hash !== next[i]?.hash) issues.push(`${old[i]?.id ?? next[i].id}: released upgrade step changed`);
    }
  }
  return issues;
}

if (import.meta.main) {
  const [plugin, lastTag] = process.argv.slice(2);
  if (!plugin || !/^hermitd(?:-[a-z]+)*$/.test(plugin) || (lastTag && !lastTag.startsWith(plugin + '--v'))) {
    throw new Error('Usage: upgrade-instructions-lint.ts <plugin-slug> [<last-plugin-tag>]');
  }
  const file = `plugins/${plugin}/CHANGELOG.md`;
  const current = fs.readFileSync(file, 'utf8');
  function gitShow(ref: string): string {
    const result = Bun.spawnSync(['git', 'show', `${ref}:${file}`]);
    if (result.exitCode !== 0) throw new Error(`Could not read ${file} at ${ref}`);
    return result.stdout.toString();
  }
  const previous = lastTag ? gitShow(lastTag) : '';
  const issues = [
    ...lintEntries(plugin, current, new Set(changelogEntries(previous).map(entry => entry.version))),
    ...compareReleasedSteps(plugin, previous, current),
  ];
  if (issues.length) {
    console.error(issues.join('\n'));
    process.exitCode = 1;
  }
}
