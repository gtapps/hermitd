import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dir, '../..');
const CORE = 'plugins/hermitd/';
const CORE_GATE = /\b(?:rc[-_ ]?(?:gate|server)|bridge[-_ ]?worktrees?|spawn[-_ ]gate)\b/gi;
const DEV_SLUG = /\b(?:hermitd-dev|dev-boot)\b/gi;
const JS_TS = /\.(?:[cm]?[jt]s|[jt]sx)(?:\.template)?$/;

// These files model generic sibling discovery/upgrades with synthetic installs.
// Only the slug check is exempted: none may reach into a live sibling.
const GENERIC_SIBLING_FIXTURES = new Set([
  'tests/evolve-finalize.test.ts',
  'tests/evolve-plan.test.ts',
  'tests/hatch-config-contract.test.ts',
  'tests/hermitd-update.test.ts',
  'tests/resolve-siblings.test.ts',
]);
// Catalog links, an example extension, and generic update syntax are not
// routing/install checks. Exempt only the example text, not the whole docs.
const DOC_EXAMPLES: Readonly<Record<string, RegExp>> = {
  'README.md': /\[dev-hermit\]\(\.\.\/hermitd-dev\/README\.md\)/g,
  'docs/faq.md': /e\.g\., `hermitd-dev` adds repo mapping, implementation, and code review agents/g,
  'docs/upgrading.md': /\(e\.g\., `hermitd-dev`\)|^claude plugin update hermitd-dev@your-org --scope local$|^    "hermitd-dev": "1\.0\.0"$/gm,
};

function excluded(file: string): boolean {
  // History may explicitly document removed commands. Data fixture trees are
  // not executed as plugin source; do not skip ordinary tests or docs.
  return /(?:^|\/)(?:CHANGELOG\.md$|changelog\.d\/)/i.test(file)
    || /^plugins\/[^/]+\/(?:tests|evals)\/(?:[^/]+\/)*_?fixtures\//.test(file);
}

function pluginFiles(root: string): string[] {
  const result = Bun.spawnSync({
    cmd: ['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'plugins', 'README.md'],
    cwd: root,
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return [...new Set(result.stdout.toString().split('\0').filter(Boolean))]
    .filter(file => !excluded(file))
    // Cached paths can be deleted in the worktree without being staged yet.
    .filter(file => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile())
    .sort();
}

function foreignPlugin(root: string, file: string, specifier: string): boolean {
  const owner = /^plugins\/([^/]+)\//.exec(file)?.[1];
  if (!owner) return false;
  const from = path.join(root, path.dirname(file));
  const pluginRoot = path.join(root, 'plugins', owner);
  const pluginRootPrefix = '${CLAUDE_PLUGIN_ROOT}/';
  let target: string;
  if (specifier.startsWith(pluginRootPrefix)) {
    target = path.resolve(pluginRoot, specifier.slice(pluginRootPrefix.length));
  } else if (specifier.startsWith('plugins/')) {
    target = path.resolve(root, specifier);
  } else if (specifier.startsWith('.' + path.sep) || specifier.startsWith('..' + path.sep) || path.isAbsolute(specifier)) {
    target = path.resolve(from, specifier);
  } else {
    return false;
  }
  const targetOwner = /^plugins\/([^/]+)(?:\/|$)/.exec(path.relative(root, target))?.[1];
  return targetOwner !== undefined && targetOwner !== owner;
}

function sourceImports(file: string, source: string): string[] {
  const parsed = ts.createSourceFile(file.replace(/\.template$/, ''), source, ts.ScriptTarget.Latest);
  const imports: string[] = [];
  function visit(node: ts.Node) {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (ts.isCallExpression(node) && (
      node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require')
      || (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'require' && node.expression.name.text === 'resolve')
    )) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) imports.push(specifier.text);
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return imports;
}

function violations(root: string, file: string, source: string): string[] {
  if (excluded(file)) return [];
  const findings = new Set<string>();
  const check = (text: string, pattern: RegExp, label: string) => {
    for (const match of text.matchAll(pattern)) findings.add(`${label}: ${match[0]}`);
  };
  if (file.startsWith(CORE)) {
    const localPath = file.slice(CORE.length);
    // Only the explicit gate can launch independent sessions. No grants,
    // background jobs or lifecycle hooks should invoke it.
    if (/^(scripts|hooks|state-templates)\//.test(localPath) && localPath !== 'scripts/rc-server.ts') {
      // The settings gate validates typed intent, but must never launch a gate.
      const active = localPath === 'scripts/apply-settings.ts'
        ? source.replace(/'Bash\(\.hermit\/bin\/hermitd-run rc-server (?:start|stop|status|gc)\)'/g, '')
        : source;
      if (localPath !== 'scripts/settings-gate.ts') check(active, CORE_GATE, 'core gate reference');
      check(source, /--spawn(?:=|\s+)worktree\b/g, 'core gate reference');
    }
    if (!GENERIC_SIBLING_FIXTURES.has(localPath)) {
      const example = DOC_EXAMPLES[localPath];
      check(`${file}\n${example ? source.replace(example, '') : source}`, DEV_SLUG, 'Dev-specific core logic');
    }
  } else if (file.startsWith('plugins/hermitd-dev/') || file === 'README.md') {
    check(`${file}\n${source}`, /hermitd-dev:rc-(?:gate|sweep)|hermitd-dev\/(?:skills|scripts)\/rc-/g, 'Dev gate');
  }

  const imports = JS_TS.test(file) ? sourceImports(file, source) : [];
  if (/\.sh(?:\.template)?$/.test(file) || (!path.extname(file) && /^#![^\n]*\b(?:ba|da|z)?sh\b/.test(source))) {
    // Match literal shell sourcing, not e.g. public command invocations.
    for (const ref of source.matchAll(/(?:^|[;&|]\s*)\s*(?:source|\.)\s+["']?((?:\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT|\.{1,2}|plugins|)\/[^\s"';&|]+)/gm)) {
      imports.push(ref[1].replace(/^\$CLAUDE_PLUGIN_ROOT\//, '${CLAUDE_PLUGIN_ROOT}/'));
    }
  }
  for (const specifier of imports) {
    if (foreignPlugin(root, file, specifier)) findings.add(`private cross-plugin import: ${specifier}`);
  }
  return [...findings];
}

test('Core owns the operator gate without automatic invocation or Dev dependencies', () => {
  const files = pluginFiles(ROOT);
  expect(files).toContain('plugins/hermitd/.claude-plugin/plugin.json');
  expect(files).toContain('plugins/hermitd-dev/.claude-plugin/plugin.json');
  expect(files).toContain('plugins/hermitd/skills/rc-gate/SKILL.md');
  expect(files).not.toContain('plugins/hermitd/skills/rc-sweep/SKILL.md');
  const findings = files.flatMap(file => {
    const source = fs.readFileSync(path.join(ROOT, file));
    if (source.includes(0)) return []; // e.g. plugin artwork, audio fixtures
    return violations(ROOT, file, source.toString()).map(finding => `${file}: ${finding}`);
  });
  expect(findings).toEqual([]);
});

test('allows a retired Remote Control grant in the settings migration', () => {
  expect(violations(ROOT, 'plugins/hermitd/scripts/apply-settings.ts', "'Bash(.hermit/bin/hermitd-run rc-server start)'")).toEqual([]);
});

test('rejects Dev gate entrypoints, grants, sweeps and old operator instructions', () => {
  const cases = [
    ['plugins/hermitd-dev/skills/rc-gate/SKILL.md', ''],
    ['plugins/hermitd/hooks/hooks.json', '{"command": "bun scripts/rc-server.ts sweep"}'],
    ['plugins/hermitd/scripts/apply-settings.ts', "const grant = 'Bash(.hermit/bin/hermitd-run rc-server sweep)';"],
    ['plugins/hermitd/scripts/monitor.ts', 'function bridgeWorktrees() {}'],
    ['plugins/hermitd/scripts/remote.sh', 'claude remote-control --spawn worktree'],
    ['README.md', 'Run `/hermitd-dev:rc-gate` to start the server.'],
  ];
  for (const [file, source] of cases) expect(violations(ROOT, file, source)).not.toEqual([]);
});

test('rejects Dev-specific core routing and installation checks', () => {
  const examples = [
    'if (slug === "hermitd-dev") route();',
    'if (installed.has("hermitd-dev")) arm();',
    'if test -e "$CLAUDE_PLUGIN_ROOT/../hermitd-dev"; then arm; fi',
    'After startup invoke /hermitd-dev:dev-boot.',
  ];
  for (const source of examples) {
    expect(violations(ROOT, 'plugins/hermitd/prompts/new.md', source))
      .toContain('Dev-specific core logic: hermitd-dev');
  }
});

test('rejects private imports in either direction, including type-only and shell imports', () => {
  const core = 'plugins/hermitd/scripts/new.ts';
  const dev = 'plugins/hermitd-dev/scripts/new.ts';
  const sibling = 'plugins/hermitd-feed/tests/new.ts';
  const cases = [
    [core, "import '../../hermitd-dev/scripts/check';", '../../hermitd-dev/scripts/check'],
    [dev, "export { helper } from '../../hermitd/scripts/lib/helper';", '../../hermitd/scripts/lib/helper'],
    [dev, "import type { Helper } from '../../hermitd/scripts/lib/helper';", '../../hermitd/scripts/lib/helper'],
    [dev, "type Helper = import('../../hermitd/scripts/lib/helper').Helper;", '../../hermitd/scripts/lib/helper'],
    [dev, "await import(`../../hermitd/scripts/lib/helper`);", '../../hermitd/scripts/lib/helper'],
    [sibling, "require('plugins/hermitd-dev/scripts/check');", 'plugins/hermitd-dev/scripts/check'],
    ['plugins/hermitd-dev/scripts/new.sh', '. "$CLAUDE_PLUGIN_ROOT/../hermitd/scripts/helper.sh"', '${CLAUDE_PLUGIN_ROOT}/../hermitd/scripts/helper.sh'],
  ];
  for (const [file, source, specifier] of cases) {
    expect(violations(ROOT, file, source)).toEqual([
      ...(file === core ? [expect.stringContaining('Dev-specific core logic')] : []),
      `private cross-plugin import: ${specifier}`,
    ]);
  }
});

test('allows generic core discovery, public CLI calls, and unrelated history and fixtures', () => {
  const cases = [
    ['plugins/hermitd/CHANGELOG.md', 'Previously run `/hermitd:rc-gate`.'],
    ['plugins/hermitd/tests/fixtures/other-plugin.ts', "import '../../hermitd-dev/scripts/check';"],
    ['plugins/hermitd/tests/evolve-plan.test.ts', 'const mockSlug = "hermitd-dev";'],
    ['plugins/hermitd/scripts/new.ts', 'const manifests = "${CLAUDE_PLUGIN_ROOT}/../*/.claude-plugin/plugin.json";'],
    ['plugins/hermitd/scripts/new.ts', "import './lib/helper';"],
    ['plugins/hermitd/scripts/new.ts', '// Resident uses claude remote-control; helpers can still switch.'],
    ['plugins/hermitd/docs/remote-endpoint.md', 'Run `claude remote-control --spawn worktree` standalone.'],
    ['plugins/hermitd-dev/scripts/new.ts', '// import "../../hermitd/scripts/lib/helper";'],
    ['plugins/hermitd-dev/scripts/new.sh', '.hermit/bin/hermitd-run domain-hatch preflight'],
    ['README.md', 'Use `/hermitd:rc-gate`.'],
  ];
  for (const [file, source] of cases) expect(violations(ROOT, file, source)).toEqual([]);
});

test('discovery includes an unstaged new file and ignores generated files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermitd-boundary-'));
  try {
    expect(Bun.spawnSync({ cmd: ['git', 'init', '-q'], cwd: root }).exitCode).toBe(0);
    const file = 'plugins/hermitd/hooks/new-hook.sh';
    fs.mkdirSync(path.join(root, 'plugins/hermitd/hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.gitignore'), '*.ignored\n');
    fs.writeFileSync(path.join(root, file), 'bun rc-server.ts sweep\n');
    fs.writeFileSync(path.join(root, 'plugins/hermitd/hooks/generated.ignored'), 'rc-server');
    const discovered = pluginFiles(root);
    expect(discovered).toEqual([file]);
    expect(violations(root, file, fs.readFileSync(path.join(root, file), 'utf8')))
      .toEqual(['core gate reference: rc-server']);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
