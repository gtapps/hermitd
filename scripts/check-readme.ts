import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { spawnSync } from 'node:child_process';

const core = 'plugins/hermitd';

// The READMEs use inline Markdown destinations and double-quoted HTML attributes.
export function pluginReadme(root: string): string {
  return root.replace(/(\]\(|(?:href|src)=")([^\s")]+)/g, (match, prefix, url: string) => {
    if (/^(?:[a-z][\w+.-]*:|[/?#])/i.test(url)) return match;
    const [path] = url.split(/[?#]/);
    const relative = posix.relative('/' + core, '/' + path) || '.';
    return prefix + relative + (path.endsWith('/') ? '/' : '') + url.slice(path.length);
  });
}

if (import.meta.main) {
  const expected = pluginReadme(readFileSync('README.md', 'utf8'));
  const result = spawnSync('diff', ['-u', core + '/README.md', '-'], {
    input: expected,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (result.error) console.error(result.error.message);
  process.exit(result.status ?? 2);
}
