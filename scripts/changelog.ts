#!/usr/bin/env bun
// Unreleased changelog entries live one file per PR in plugins/<slug>/changelog.d/.
//
//   bun scripts/changelog.ts show <slug>             -> print them combined, nothing when there are none
//   bun scripts/changelog.ts release <slug> <X.Y.Z>  -> write them into CHANGELOG.md and delete the files

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const UPGRADE = 'Upgrade Instructions';
const SECTIONS = ['Added', 'Changed', 'Fixed', 'Removed', 'Security', UPGRADE];
const STEP = /^(?:\d+[.)]|[-*+])\s+/;

export function entryFiles(slug: string, root = ROOT): string[] {
  const dir = path.join(root, 'plugins', slug, 'changelog.d');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith('.md'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map(name => path.join(dir, name));
}

export function combine(files: { name: string; text: string }[]): string {
  const sections = new Map(SECTIONS.map(name => [name, [] as string[][]]));
  for (const { name, text } of files) {
    let items: string[][] | undefined;
    let item: string[] | undefined;
    let fence: string | undefined;
    for (const line of text.split('\n')) {
      const fail = (problem: string) => new Error(`${name}: ${problem}: ${line}`);
      const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        item!.push(line);
        if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      } else if (/^#/.test(line)) {
        items = sections.get(/^### (.*?)\s*$/.exec(line)?.[1] ?? '');
        item = undefined;
        if (!items) throw fail(`heading must be one of ${SECTIONS.map(section => `### ${section}`).join(', ')}`);
      } else if (items && (STEP.test(line) || line.startsWith('**'))) {
        items.push(item = [line]);
      } else if (item && /^(?:\s|$)/.test(line)) {
        item.push(line);
        if (marker) fence = marker[1];
      } else if (line.trim()) {
        throw fail('expected a list item, or an indented line under one');
      }
    }
    if (fence) throw new Error(`${name}: code fence is never closed`);
  }
  return SECTIONS.flatMap(name => {
    const items = sections.get(name)!.map(lines => lines.join('\n').trimEnd());
    if (!items.length) return [];
    if (name !== UPGRADE) return [`### ${name}\n\n${items.join('\n')}`];
    const steps = items.filter(item => !item.startsWith('**')).map((item, i) => item.replace(STEP, `${i + 1}. `));
    const notes = items.filter(item => item.startsWith('**'));
    return [`### ${name}\n\n${[steps.join('\n'), ...notes].filter(Boolean).join('\n\n')}`];
  }).join('\n\n');
}

export function unreleasedEntries(slug: string, root = ROOT): string {
  return combine(entryFiles(slug, root).map(file => ({ name: path.relative(root, file), text: fs.readFileSync(file, 'utf8') })));
}

export function release(slug: string, version: string, date: string, root = ROOT): void {
  const body = unreleasedEntries(slug, root);
  if (!body) throw new Error(`plugins/${slug}/changelog.d has no entries`);
  const file = path.join(root, 'plugins', slug, 'CHANGELOG.md');
  const changelog = fs.readFileSync(file, 'utf8');
  if (!changelog.startsWith('# Changelog\n')) throw new Error(`${file}: expected "# Changelog" on the first line`);
  if (changelog.includes(`\n## [${version}]`)) throw new Error(`${file}: ${version} is already there`);
  const rest = changelog.slice('# Changelog\n'.length).trimStart();
  fs.writeFileSync(file, `# Changelog\n\n## [${version}] - ${date}\n\n${body}\n\n${rest}`);
  for (const entry of entryFiles(slug, root)) fs.rmSync(entry);
}

if (import.meta.main) {
  const [verb, slug = '', version = ''] = process.argv.slice(2);
  if (!fs.existsSync(path.join(ROOT, 'plugins', slug, 'CHANGELOG.md'))) throw new Error(`No plugins/${slug}/CHANGELOG.md`);
  if (verb === 'show') {
    const body = unreleasedEntries(slug);
    if (body) console.log(body);
  } else if (verb === 'release' && /^\d+\.\d+\.\d+$/.test(version)) {
    release(slug, version, new Date().toISOString().slice(0, 10));
  } else {
    throw new Error('Usage: changelog.ts show <slug> | release <slug> <X.Y.Z>');
  }
}
