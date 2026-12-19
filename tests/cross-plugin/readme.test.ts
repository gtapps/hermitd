import { expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { pluginReadme } from '../../scripts/check-readme';

const root = resolve(import.meta.dir, '../..');
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');
const mirror = 'plugins/hermitd/README.md';

test('the check runs from any directory and reserves exit 1 for mirror differences', () => {
  const project = mkdtempSync(resolve(tmpdir(), 'readme-check-'));
  try {
    const cwd = resolve(project, dirname(mirror));
    const script = 'scripts/check-readme.ts';
    mkdirSync(cwd, { recursive: true });
    mkdirSync(resolve(project, 'scripts'));
    copyFileSync(resolve(root, script), resolve(project, script));
    const check = () => Bun.spawnSync([process.execPath, resolve(project, script)], { cwd }).exitCode;
    writeFileSync(resolve(project, mirror), 'original');
    expect(check()).toBe(2);
    writeFileSync(resolve(project, 'README.md'), 'different');
    expect(check()).toBe(1);
    writeFileSync(resolve(project, 'README.md'), 'original');
    expect(check()).toBe(0);
  } finally {
    rmSync(project, { recursive: true });
  }
});

test('only relative destinations change in the plugin copy', () => {
  expect(pluginReadme(`[guide](plugins/hermitd/docs/?q=x#more) [other](plugins/new/README.md)
<a href="LICENSE"><img src="plugins/hermitd/assets/demo.png"></a>
[here](#here) [web](https://example.com/plugins/hermitd/) \`plugins/hermitd/docs/\``))
    .toBe(`[guide](docs/?q=x#more) [other](../new/README.md)
<a href="../../LICENSE"><img src="assets/demo.png"></a>
[here](#here) [web](https://example.com/plugins/hermitd/) \`plugins/hermitd/docs/\``);
});

function links(markdown: string) {
  return new Set(Array.from(markdown.matchAll(/(?:\]\(|(?:href|src)=")([^\s")]+)/g), m => m[1]));
}

test('the mirror includes every root destination and may carry additional links', () => {
  const actual = links(read(mirror));
  expect([...links(pluginReadme(read('README.md')))].filter(url => !actual.has(url))).toEqual([]);
});

for (const file of ['README.md', mirror]) {
  test(`${file} links resolve to local files and headings`, () => {
    for (const url of links(read(file))) {
      if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(url)) continue;
      const [path, fragment] = url.split('#');
      const target = path ? resolve(root, dirname(file), path.split('?')[0]) : resolve(root, file);
      expect(existsSync(target), url).toBe(true);
      if (!fragment) continue;
      const headings = [...read(target).matchAll(/^#{1,6} +(.+)$/gm)].map(([, heading]) =>
        heading.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'));
      expect(headings, url).toContain(fragment);
    }
  });
}

test('both release skills use the shared README check', () => {
  for (const dir of ['.agents', '.claude']) {
    expect(read(`${dir}/skills/release/SKILL.md`)).toContain('bun scripts/check-readme.ts');
  }
});
