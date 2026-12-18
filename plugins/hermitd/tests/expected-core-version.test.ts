import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, SCRIPTS_DIR, runBash } from './helpers/run';
import { setupWorkdir, hermit, write } from './helpers/workdir';
import {
  formatCoreCandidate, normalizeExpectedCoreVersion, resolveCoreCandidate,
  type CatalogRunner,
} from '../scripts/lib/marketplace-catalog';
import {
  runUpdate, type PlanCoreInfo, type RunResult, type UpdateTarget,
} from '../scripts/lib/update-sequence';
import { current, readReceipt } from '../scripts/lib/upgrade-attempt';

function makeRunner(responses: Record<string, RunResult>): CatalogRunner {
  return async argv => responses[argv.join(' ')] ?? { code: 1, out: '' };
}

describe('marketplace-catalog resolution', () => {
  test('normalizeExpectedCoreVersion accepts concrete semver and rejects non-concrete values', () => {
    expect(normalizeExpectedCoreVersion('1.4.61')).toBe('1.4.61');
    expect(normalizeExpectedCoreVersion('v1.4.61')).toBe('1.4.61');
    expect(normalizeExpectedCoreVersion(' 1.4.61-rc.1+build.2 ')).toBe('1.4.61-rc.1+build.2');
    expect(normalizeExpectedCoreVersion('latest')).toBeNull();
    expect(normalizeExpectedCoreVersion('stable')).toBeNull();
    expect(normalizeExpectedCoreVersion('')).toBeNull();
    expect(normalizeExpectedCoreVersion('1.4')).toBeNull();
  });

  test('resolves matching marketplace.json, plugin.json, ref, and git revision', async () => {
    const loc = '/tmp/mp/hermitd';
    const run = makeRunner({
      'claude plugin marketplace list --json': {
        code: 0,
        out: JSON.stringify([{ name: 'hermitd', source: 'github', repo: 'gtapps/hermitd', installLocation: loc }]),
      },
      [`git -C ${loc} rev-parse HEAD`]: { code: 0, out: '5ec2fa9dc1234567890abcdef1234567890abcde\n' },
      [`git -C ${loc} symbolic-ref --short HEAD`]: { code: 0, out: 'main\n' },
      [`cat ${loc}/.claude-plugin/marketplace.json`]: {
        code: 0,
        out: JSON.stringify({ plugins: [{ name: 'hermitd', source: './plugins/hermitd', version: '1.4.61' }] }),
      },
      [`cat ${loc}/plugins/hermitd/.claude-plugin/plugin.json`]: {
        code: 0,
        out: JSON.stringify({ name: 'hermitd', version: '1.4.61' }),
      },
    });
    const res = await resolveCoreCandidate(run, 'hermitd');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.candidate).toEqual({
      marketplace: 'hermitd',
      installLocation: loc,
      source: 'github:gtapps/hermitd',
      ref: 'main',
      revision: '5ec2fa9dc1234567890abcdef1234567890abcde',
      version: '1.4.61',
      marketplaceVersion: '1.4.61',
      pluginVersion: '1.4.61',
    });
    expect(formatCoreCandidate(res.candidate)).toBe('v1.4.61 (marketplace hermitd, ref main, rev 5ec2fa9dc)');
  });

  test('fails closed when marketplace.json and plugin.json disagree', async () => {
    const loc = '/tmp/mp/hermitd';
    const run = makeRunner({
      'claude plugin marketplace list --json': {
        code: 0,
        out: JSON.stringify([{ name: 'hermitd', source: 'directory', path: loc, installLocation: loc }]),
      },
      [`cat ${loc}/.claude-plugin/marketplace.json`]: {
        code: 0,
        out: JSON.stringify({ plugins: [{ name: 'hermitd', source: './plugins/hermitd', version: '1.4.61' }] }),
      },
      [`cat ${loc}/plugins/hermitd/.claude-plugin/plugin.json`]: {
        code: 0,
        out: JSON.stringify({ name: 'hermitd', version: '1.4.62' }),
      },
    });
    const res = await resolveCoreCandidate(run, 'hermitd');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('version_conflict');
    expect(res.detail).toContain('1.4.61');
    expect(res.detail).toContain('1.4.62');
  });

  test('fails closed when plugin source escapes the marketplace directory', async () => {
    const loc = '/tmp/mp/hermitd';
    const run = makeRunner({
      'claude plugin marketplace list --json': {
        code: 0,
        out: JSON.stringify([{ name: 'hermitd', source: 'directory', path: loc, installLocation: loc }]),
      },
      [`cat ${loc}/.claude-plugin/marketplace.json`]: {
        code: 0,
        out: JSON.stringify({ plugins: [{ name: 'hermitd', source: '../../outside', version: '1.4.61' }] }),
      },
    });
    const res = await resolveCoreCandidate(run, 'hermitd');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('plugin_manifest_unreadable');
    expect(res.detail).toContain('escapes');
  });

  test('fails closed on missing, malformed, or unregistered catalog', async () => {
    const unregistered = await resolveCoreCandidate(makeRunner({
      'claude plugin marketplace list --json': { code: 0, out: '[]' },
    }), 'hermitd');
    expect(unregistered.ok).toBe(false);
    if (!unregistered.ok) expect(unregistered.reason).toBe('marketplace_not_found');

    const loc = '/tmp/mp/hermitd';
    const malformed = await resolveCoreCandidate(makeRunner({
      'claude plugin marketplace list --json': {
        code: 0,
        out: JSON.stringify([{ name: 'hermitd', installLocation: loc }]),
      },
      [`cat ${loc}/.claude-plugin/marketplace.json`]: { code: 0, out: '{not-json' },
    }), 'hermitd');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.reason).toBe('catalog_unreadable');
  });
});

interface GuardScenario {
  catalogVersion?: string | null;
  refreshedCatalogVersion?: string | null;
  pluginJsonVersion?: string | null;
  afterCoreVersion?: string;
  refreshFails?: boolean;
  lockFails?: boolean;
  listAfterFails?: boolean;
  malformedCatalog?: boolean;
  ref?: string;
  revision?: string;
}

async function runGuardScenario(s: GuardScenario, opts: { dryRun?: boolean; expectedCoreVersion?: string } = {}) {
  const wd = setupWorkdir();
  const proj = wd.dir;
  try {
    write(hermit(proj, 'config.json'), JSON.stringify({ _hermit_versions: { hermitd: '1.2.0', 'hermitd-scribe': '0.0.5' } }));
    const calls: string[] = [];
    const install = path.join(proj, 'cache', 'hermitd');
    const mpLoc = path.join(proj, 'mp', 'hermitd');
    let refreshed = false;
    let lists = 0;
    let lastPlanInfo: PlanCoreInfo | undefined;

    const currentCatalogVer = () => (refreshed && s.refreshedCatalogVersion !== undefined ? s.refreshedCatalogVersion : (s.catalogVersion ?? '1.3.0'));
    const currentPluginVer = () => (s.pluginJsonVersion !== undefined ? s.pluginJsonVersion : currentCatalogVer());

    const run: UpdateTarget['run'] = async argv => {
      const cmd = argv.join(' ');
      calls.push(cmd);
      if (cmd === 'claude plugin list --json') {
        if (lists > 0 && s.listAfterFails) { lists++; return { code: 1, out: '' }; }
        const coreVer = lists++ === 0 ? '1.2.0' : (s.afterCoreVersion ?? currentCatalogVer() ?? '1.2.0');
        return {
          code: 0,
          out: JSON.stringify([
            { id: 'hermitd@hermitd', scope: 'project', enabled: true, version: coreVer, projectPath: proj, installPath: install },
            { id: 'hermitd-scribe@hermitd', scope: 'project', enabled: true, version: '0.0.5', projectPath: proj },
          ]),
        };
      }
      if (cmd === 'claude plugin marketplace list --json') {
        return {
          code: 0,
          out: JSON.stringify([{ name: 'hermitd', source: 'github', repo: 'gtapps/hermitd', installLocation: mpLoc }]),
        };
      }
      if (cmd === 'claude plugin marketplace update hermitd') {
        refreshed = true;
        return { code: s.refreshFails ? 1 : 0, out: '' };
      }
      if (cmd === `git -C ${mpLoc} rev-parse HEAD`) {
        return { code: 0, out: `${s.revision ?? 'abcdef1234567890abcdef1234567890abcdef12'}\n` };
      }
      if (cmd === `git -C ${mpLoc} symbolic-ref --short HEAD`) {
        return { code: 0, out: `${s.ref ?? 'main'}\n` };
      }
      if (cmd === `cat ${mpLoc}/.claude-plugin/marketplace.json`) {
        if (s.malformedCatalog) return { code: 0, out: 'not-json' };
        const ver = currentCatalogVer();
        return {
          code: 0,
          out: JSON.stringify({ plugins: [{ name: 'hermitd', source: './plugins/hermitd', ...(ver ? { version: ver } : {}) }] }),
        };
      }
      if (cmd === `cat ${mpLoc}/plugins/hermitd/.claude-plugin/plugin.json`) {
        const ver = currentPluginVer();
        return { code: 0, out: JSON.stringify({ name: 'hermitd', ...(ver ? { version: ver } : {}) }) };
      }
      if (argv[0] === 'cat') return { code: 0, out: JSON.stringify({ engines: { 'claude-code': '>=2.1.300' } }) };
      if (argv[1] === 'await-upgrade' || argv[1] === 'await-quiet') return { code: 0, out: '{"status":"ready"}' };
      if (argv[0] === 'bun') return { code: 0, out: '{"summary":"ok"}\n' };
      return { code: 0, out: '' };
    };

    const target: UpdateTarget = {
      trigger: 'test',
      mode: 'host-plugins',
      updatesPlugins: true,
      includeUserScope: false,
      needsPlugins: true,
      markerAtStart: false,
      run,
      printPlan(_u, _s, coreInfo) {
        lastPlanInfo = coreInfo;
        calls.push('plan');
      },
      async withMarketplaceLock(mp, fn, required) {
        calls.push(`lock-enter ${mp} required=${Boolean(required)}`);
        if (s.lockFails) throw new Error(`Timed out waiting for marketplace lock on '${mp}'`);
        try { return await fn(); }
        finally { calls.push(`lock-exit ${mp}`); }
      },
      async updatePlugin({ id, scope }) {
        calls.push(`claude plugin update ${id} --scope ${scope}`);
        return 'ok';
      },
      stateDir: () => hermit(proj, 'state'),
      stampMarker() {},
      clearMarker() {},
      live: async anyOk => anyOk,
      preflight: async () => null,
      bounce: async () => { calls.push('bounce'); return true; },
      doctor: async () => {
        calls.push('doctor');
        write(hermit(proj, 'state', 'doctor-report.json'), JSON.stringify({ ts: new Date().toISOString(), checks: [{ id: 'runtime', status: 'ok' }] }));
      },
      historyFields: async o => ({ restarted: o.restarted }),
      printSummary() { calls.push('summary'); },
      installHostCli: async () => { calls.push('install-cli'); },
    };

    const code = await runUpdate(target, {
      projectDir: proj,
      dryRun: opts.dryRun ?? false,
      assumeYes: true,
      expectedCoreVersion: opts.expectedCoreVersion,
    });
    const historyFile = hermit(proj, 'state', 'update-history.jsonl');
    const rows = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
    const dir = hermit(proj);
    const attempt = current(dir);
    return {
      code,
      calls,
      planInfo: lastPlanInfo,
      history: rows.at(-1) ?? null,
      events: attempt ? readReceipt(dir, attempt.attempt_id) : [],
    };
  } finally { wd.cleanup(); }
}

describe('expected-core-version guard regression cases', () => {
  test('case 1: marketplace resolves requested version -> dry-run reports it without refreshing, apply proceeds and records audit fields', async () => {
    const dry = await runGuardScenario({ catalogVersion: '1.3.0', ref: 'main', revision: '1111222233334444' }, { dryRun: true, expectedCoreVersion: '1.3.0' });
    expect(dry.code).toBe(0);
    expect(dry.calls.some(c => c.includes('marketplace update'))).toBe(false);
    expect(dry.planInfo?.candidate?.ok).toBe(true);
    if (dry.planInfo?.candidate?.ok) {
      expect(dry.planInfo.candidate.candidate.version).toBe('1.3.0');
      expect(dry.planInfo.candidate.candidate.ref).toBe('main');
      expect(dry.planInfo.candidate.candidate.revision).toBe('1111222233334444');
    }

    const applied = await runGuardScenario({ catalogVersion: '1.3.0', ref: 'main', revision: '1111222233334444' }, { expectedCoreVersion: '1.3.0' });
    expect(applied.code).toBe(0);
    expect(applied.calls.indexOf('lock-enter hermitd required=true')).toBeLessThan(applied.calls.indexOf('claude plugin marketplace update hermitd'));
    expect(applied.calls.indexOf('claude plugin update hermitd@hermitd --scope project')).toBeLessThan(applied.calls.indexOf('lock-exit hermitd'));
    expect(applied.calls).toContain('bounce');
    expect(applied.history).toMatchObject({
      expected_core_version: '1.3.0',
      resolved_core_version: '1.3.0',
      marketplace_ref: 'main',
      marketplace_revision: '1111222233334444',
      restarted: true,
    });
  });

  test('case 2: marketplace resolves different version -> stops before any plugin pin moves and records mismatch', async () => {
    const r = await runGuardScenario({ catalogVersion: '1.4.0', ref: 'main', revision: 'deadbeef0000' }, { expectedCoreVersion: '1.3.0' });
    expect(r.code).toBe(1);
    expect(r.calls.some(c => c.startsWith('claude plugin update '))).toBe(false);
    expect(r.calls).not.toContain('bounce');
    expect(r.events).toContainEqual(expect.objectContaining({
      event: 'blocked',
      reason: 'expected_core_version_mismatch',
      expected_core_version: '1.3.0',
      resolved_core_version: '1.4.0',
    }));
    expect(r.history).toMatchObject({
      expected_core_version: '1.3.0',
      resolved_core_version: '1.4.0',
      marketplace_ref: 'main',
      marketplace_revision: 'deadbeef0000',
      restarted: false,
      await: { status: 'blocked', reason: 'expected_core_version_mismatch' },
    });
  });

  test('case 3: unreadable/malformed catalog or failed marketplace refresh fails closed before mutation', async () => {
    const badCatalog = await runGuardScenario({ malformedCatalog: true }, { expectedCoreVersion: '1.3.0' });
    expect(badCatalog.code).toBe(1);
    expect(badCatalog.calls.some(c => c.startsWith('claude plugin update '))).toBe(false);
    expect(badCatalog.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'core_catalog_unreadable' }));
    expect(badCatalog.history).toMatchObject({
      expected_core_version: '1.3.0',
      resolved_core_version: null,
      await: { status: 'blocked', reason: 'core_catalog_unreadable' },
    });

    const badRefresh = await runGuardScenario({ refreshFails: true }, { expectedCoreVersion: '1.3.0' });
    expect(badRefresh.code).toBe(1);
    expect(badRefresh.calls.some(c => c.startsWith('claude plugin update '))).toBe(false);
    expect(badRefresh.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'core_catalog_unreadable' }));

    const badLock = await runGuardScenario({ lockFails: true }, { expectedCoreVersion: '1.3.0' });
    expect(badLock.code).toBe(1);
    expect(badLock.calls.some(c => c.startsWith('claude plugin update '))).toBe(false);
    expect(badLock.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'core_catalog_unreadable' }));
  });

  test('case 4: marketplace changes between dry-run and apply, or post-update pin differs -> aborts without applying/restarting', async () => {
    // Catalog was 1.3.0 before refresh, but `marketplace update` advances it to 1.4.0.
    const driftedBeforeApply = await runGuardScenario(
      { catalogVersion: '1.3.0', refreshedCatalogVersion: '1.4.0' },
      { expectedCoreVersion: '1.3.0' },
    );
    expect(driftedBeforeApply.code).toBe(1);
    expect(driftedBeforeApply.calls.some(c => c.startsWith('claude plugin update '))).toBe(false);
    expect(driftedBeforeApply.events).toContainEqual(expect.objectContaining({ event: 'blocked', reason: 'expected_core_version_mismatch' }));

    // External concurrent refresh caused `claude plugin update` to install 1.4.0 despite 1.3.0 pre-check.
    const driftedDuringUpdate = await runGuardScenario(
      { catalogVersion: '1.3.0', afterCoreVersion: '1.4.0' },
      { expectedCoreVersion: '1.3.0' },
    );
    expect(driftedDuringUpdate.code).toBe(1);
    expect(driftedDuringUpdate.calls).not.toContain('bounce');
    expect(driftedDuringUpdate.events).toContainEqual(expect.objectContaining({
      event: 'blocked',
      reason: 'expected_core_version_mismatch',
      expected_core_version: '1.3.0',
      resolved_core_version: '1.4.0',
    }));
  });

  test('case 4b: an unreadable pin list after the update blocks instead of restarting unverified', async () => {
    const r = await runGuardScenario({ catalogVersion: '1.3.0', listAfterFails: true }, { expectedCoreVersion: '1.3.0' });
    expect(r.code).toBe(1);
    expect(r.calls).not.toContain('bounce');
    expect(r.events).toContainEqual(expect.objectContaining({
      event: 'blocked',
      reason: 'expected_core_version_mismatch',
      expected_core_version: '1.3.0',
      resolved_core_version: null,
    }));
    expect(r.history).toMatchObject({ pins_verified: false, restarted: false, await: { status: 'blocked' } });
  });

  test('case 5: without --expected-core-version, existing behavior is preserved even if catalog is unreadable or refresh fails', async () => {
    const r = await runGuardScenario({ malformedCatalog: true, refreshFails: true, afterCoreVersion: '1.3.0' });
    expect(r.code).toBe(0);
    expect(r.calls).toContain('claude plugin update hermitd@hermitd --scope project');
    expect(r.calls).toContain('bounce');
  });
});

describe('CLI and wrapper --expected-core-version plumbing', () => {
  test('hermitd-update.sh dry-run reports candidate version/ref/rev and rejects invalid expected version', async () => {
    const wd = setupWorkdir();
    const proj = wd.dir;
    try {
      fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
      write(hermit(proj, 'config.json'), JSON.stringify({ _hermit_versions: { hermitd: '1.2.0' } }));
      const mpLoc = path.join(proj, 'mp', 'hermitd');
      fs.mkdirSync(path.join(mpLoc, '.claude-plugin'), { recursive: true });
      fs.mkdirSync(path.join(mpLoc, 'plugins', 'hermitd', '.claude-plugin'), { recursive: true });
      write(path.join(mpLoc, '.claude-plugin', 'marketplace.json'), JSON.stringify({
        plugins: [{ name: 'hermitd', source: './plugins/hermitd', version: '1.3.0' }],
      }));
      write(path.join(mpLoc, 'plugins', 'hermitd', '.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'hermitd', version: '1.3.0',
      }));
      const stub = path.join(proj, '.stub');
      fs.mkdirSync(stub, { recursive: true });
      write(path.join(stub, 'claude'), `#!/usr/bin/env bash
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[{"id":"hermitd@hermitd","scope":"project","enabled":true,"version":"1.2.0","projectPath":"%s"}]' "${proj}"
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "marketplace" ] && [ "$3" = "list" ]; then
  printf '[{"name":"hermitd","source":"directory","path":"%s","installLocation":"%s"}]' "${mpLoc}" "${mpLoc}"
  exit 0
fi
exit 0
`);
      fs.chmodSync(path.join(stub, 'claude'), 0o755);
      const env = { HOME: proj, CLAUDE_CONFIG_DIR: path.join(proj, 'cfg'), PATH: `${stub}:${process.env.PATH}` };

      const dry = await runBash(path.join(SCRIPTS_DIR, 'hermitd-update.sh'), { args: ['--dry-run', '--expected-core-version', '1.3.0'], cwd: proj, env });
      expect(dry.exitCode).toBe(0);
      expect(dry.stdout).toContain('Core candidate (local catalog): v1.3.0 (marketplace hermitd');
      expect(dry.stdout).toContain('Expected core version: v1.3.0 (matches local catalog');

      const bad = await runBash(path.join(SCRIPTS_DIR, 'hermitd-update.sh'), { args: ['--expected-core-version', 'latest'], cwd: proj, env });
      expect(bad.exitCode).toBe(2);
      expect(bad.stderr).toContain('Invalid --expected-core-version');

      const missing = await runBash(path.join(SCRIPTS_DIR, 'hermitd-update.sh'), { args: ['--expected-core-version'], cwd: proj, env });
      expect(missing.exitCode).toBe(2);
    } finally { wd.cleanup(); }
  });

  test('hermitd-docker.sh rejects --expected-core-version combined with --cc-only', async () => {
    const wd = setupWorkdir();
    const proj = wd.dir;
    try {
      fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
      write(hermit(proj, 'config.json'), '{}');
      write(path.join(proj, 'docker-compose.hermit.yml'), 'services:\n  hermit:\n    image: test\n');
      write(path.join(proj, 'Dockerfile.hermit'), 'FROM ubuntu:26.04\n');
      const res = await runBash(path.join(SCRIPTS_DIR, 'hermitd-docker.sh'), { args: ['update', '--cc-only', '--expected-core-version', '1.3.0'], cwd: proj });
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('cannot be combined with --cc-only');
    } finally { wd.cleanup(); }
  });

  test('hermitd-cli.ts blocks Docker host core pin move when host marketplace resolves a different version', async () => {
    const wd = setupWorkdir();
    const proj = wd.dir;
    try {
      fs.mkdirSync(hermit(proj, 'bin'), { recursive: true });
      write(hermit(proj, 'config.json'), JSON.stringify({ _hermit_versions: { hermitd: '1.2.0' } }));
      write(path.join(proj, 'docker-compose.hermit.yml'), 'services:\n  hermit:\n    image: test\n');
      const mpLoc = path.join(proj, 'mp', 'hermitd');
      fs.mkdirSync(path.join(mpLoc, '.claude-plugin'), { recursive: true });
      fs.mkdirSync(path.join(mpLoc, 'plugins', 'hermitd', '.claude-plugin'), { recursive: true });
      write(path.join(mpLoc, '.claude-plugin', 'marketplace.json'), JSON.stringify({
        plugins: [{ name: 'hermitd', source: './plugins/hermitd', version: '1.4.0' }],
      }));
      write(path.join(mpLoc, 'plugins', 'hermitd', '.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'hermitd', version: '1.4.0',
      }));
      const stub = path.join(proj, '.stub');
      fs.mkdirSync(stub, { recursive: true });
      const pinCalls = path.join(proj, 'pin-calls.txt');
      write(path.join(stub, 'claude'), `#!/usr/bin/env bash
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf '[{"id":"hermitd@hermitd","scope":"local","enabled":true,"version":"1.2.0","projectPath":"%s","installPath":"%s"}]' "${proj}" "${PLUGIN_ROOT}"
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "marketplace" ] && [ "$3" = "list" ]; then
  printf '[{"name":"hermitd","source":"directory","path":"%s","installLocation":"%s"}]' "${mpLoc}" "${mpLoc}"
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "marketplace" ] && [ "$3" = "update" ]; then
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "update" ]; then
  echo "$*" >> "${pinCalls}"
  exit 0
fi
exit 0
`);
      write(path.join(stub, 'docker'), `#!/usr/bin/env bash
if [ "$1" = "ps" ]; then echo "abcdef012345"; exit 0; fi
if [ "$1" = "exec" ]; then
  printf '[{"id":"hermitd@hermitd","scope":"local","enabled":true,"version":"1.2.0","projectPath":"%s"}]' "${proj}"
  exit 0
fi
exit 0
`);
      fs.chmodSync(path.join(stub, 'claude'), 0o755);
      fs.chmodSync(path.join(stub, 'docker'), 0o755);

      const proc = Bun.spawn({
        cmd: [process.execPath, path.join(SCRIPTS_DIR, 'hermitd-cli.ts'), 'update', '--yes', '--expected-core-version', '1.3.0'],
        cwd: proj,
        env: {
          ...process.env,
          HOME: proj,
          CLAUDE_CONFIG_DIR: path.join(proj, 'cfg'),
          CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(proj, 'plugins'),
          PATH: `${stub}:${process.env.PATH}`,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain('Expected core version v1.3.0');
      expect(stderr).toContain('v1.4.0');
      expect(fs.existsSync(pinCalls)).toBe(false);
      const historyFile = hermit(proj, 'state', 'update-history.jsonl');
      expect(fs.existsSync(historyFile)).toBe(true);
      const row = JSON.parse(fs.readFileSync(historyFile, 'utf8').trim());
      expect(row).toMatchObject({
        expected_core_version: '1.3.0',
        resolved_core_version: '1.4.0',
        await: { status: 'blocked', reason: 'expected_core_version_mismatch' },
      });
    } finally { wd.cleanup(); }
  });
});
