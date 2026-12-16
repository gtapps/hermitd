import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '../..');
const PLUGINS = path.join(ROOT, 'plugins');
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The entire catalog is present only in a repository-wide suite. Core's own
// suite must also run in an installation where some catalog entries are absent.
test('marketplace.json and plugin dirs are in sync (name + version, bidirectional)', () => {
  const marketplace = readJson(path.join(ROOT, '.claude-plugin', 'marketplace.json'));
  const listed = new Set<string>();

  for (const entry of marketplace.plugins) {
    // The source path is canonical; entry.name need not equal the directory.
    const dir = path.basename(entry.source);
    listed.add(dir);
    const manifest = path.join(PLUGINS, dir, '.claude-plugin', 'plugin.json');
    expect({ name: entry.name, hasManifest: fs.existsSync(manifest) })
      .toEqual({ name: entry.name, hasManifest: true });
    const pj = readJson(manifest);
    expect({ name: entry.name, version: entry.version })
      .toEqual({ name: pj.name, version: pj.version });
  }

  for (const slug of fs.readdirSync(PLUGINS)) {
    if (!fs.existsSync(path.join(PLUGINS, slug, '.claude-plugin', 'plugin.json'))) continue;
    expect({ slug, listedInMarketplace: listed.has(slug) })
      .toEqual({ slug, listedInMarketplace: true });
  }
});
