/**
 * Resolve the core `hermitd` plugin's candidate version, source, ref, and git revision
 * from the local marketplace catalog that `claude plugin update` consumes.
 *
 * Uses a `run` callback so the same logic inspects either the host filesystem or a
 * Docker container's isolated `claude-config` volume.
 */

import fs from 'node:fs';
import path from 'node:path';
import { registryDir } from './host-registry';
import { acquireLockWithWait, releaseLock } from './lockfile';

export type CatalogRunner = (argv: string[]) => Promise<{ code: number; out: string }>;

export interface CoreCandidate {
  marketplace: string;
  installLocation: string;
  source: string | null;
  ref: string | null;
  revision: string | null;
  version: string;
  marketplaceVersion: string | null;
  pluginVersion: string | null;
}

export type CoreCandidateFailureReason =
  | 'marketplace_not_found'
  | 'catalog_unreadable'
  | 'core_entry_missing'
  | 'plugin_manifest_unreadable'
  | 'version_missing'
  | 'version_conflict';

export type CoreCandidateResolution =
  | { ok: true; candidate: CoreCandidate }
  | {
      ok: false;
      reason: CoreCandidateFailureReason;
      detail: string;
      marketplace: string;
      installLocation?: string;
      source?: string | null;
      ref?: string | null;
      revision?: string | null;
    };

export const STRICT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Normalize and validate an `--expected-core-version` value; returns null if malformed. */
export function normalizeExpectedCoreVersion(raw: string): string | null {
  const trimmed = raw.trim().replace(/^v/, '');
  return STRICT_SEMVER.test(trimmed) ? trimmed : null;
}

/** Extract the marketplace name backing the first `hermitd@<mp>` row, or null. */
export function coreMarketplace(rows: { id: string }[]): string | null {
  const row = rows.find(r => r.id.startsWith('hermitd@'));
  if (!row) return null;
  const mp = row.id.slice('hermitd@'.length).trim();
  return mp || null;
}

function describeSource(entry: Record<string, unknown>): string | null {
  const kind = typeof entry.source === 'string' ? entry.source.trim() : '';
  if (kind === 'github' && typeof entry.repo === 'string' && entry.repo.trim()) return `github:${entry.repo.trim()}`;
  if (kind === 'git' && typeof entry.url === 'string' && entry.url.trim()) return `git:${entry.url.trim()}`;
  if (kind === 'directory' && typeof entry.path === 'string' && entry.path.trim()) return `directory:${entry.path.trim()}`;
  return kind || null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isWithin(root: string, candidate: string): boolean {
  const normRoot = path.posix.resolve(root);
  const normCandidate = path.posix.resolve(candidate);
  return normCandidate === normRoot || normCandidate.startsWith(normRoot.replace(/\/+$/, '') + '/');
}

/**
 * Inspect the local marketplace catalog and core plugin manifest without mutating anything.
 *
 * Empirically, `claude plugin update` resolves the installed version from the plugin's
 * own `.claude-plugin/plugin.json` for local relative sources. When `marketplace.json`
 * also declares a version and disagrees with `plugin.json`, fail closed with `version_conflict`.
 */
export async function resolveCoreCandidate(run: CatalogRunner, marketplace: string): Promise<CoreCandidateResolution> {
  const listed = await run(['claude', 'plugin', 'marketplace', 'list', '--json']);
  if (listed.code !== 0) {
    return { ok: false, reason: 'marketplace_not_found', detail: 'Could not read `claude plugin marketplace list --json`', marketplace };
  }
  let entries: unknown;
  try { entries = JSON.parse(listed.out); }
  catch { return { ok: false, reason: 'marketplace_not_found', detail: 'Malformed `claude plugin marketplace list --json` output', marketplace }; }
  if (!Array.isArray(entries)) {
    return { ok: false, reason: 'marketplace_not_found', detail: 'Invalid marketplace list payload', marketplace };
  }
  const mpEntry = entries.find((e: any) => e && typeof e === 'object' && e.name === marketplace) as Record<string, unknown> | undefined;
  const installLocation = mpEntry ? nonEmptyString(mpEntry.installLocation) : null;
  if (!mpEntry || !installLocation) {
    return { ok: false, reason: 'marketplace_not_found', detail: `Marketplace '${marketplace}' is not registered or has no installLocation`, marketplace };
  }

  const source = describeSource(mpEntry);
  let ref = nonEmptyString(mpEntry.ref);
  let revision: string | null = null;
  const revResult = await run(['git', '-C', installLocation, 'rev-parse', 'HEAD']);
  if (revResult.code === 0) {
    const sha = revResult.out.trim().split('\n')[0]?.trim() ?? '';
    if (sha) revision = sha;
  }
  if (!ref) {
    const branchResult = await run(['git', '-C', installLocation, 'symbolic-ref', '--short', 'HEAD']);
    if (branchResult.code === 0 && branchResult.out.trim()) {
      ref = branchResult.out.trim().split('\n')[0]?.trim() || null;
    } else {
      const tagResult = await run(['git', '-C', installLocation, 'describe', '--tags', '--exact-match']);
      if (tagResult.code === 0 && tagResult.out.trim()) {
        ref = tagResult.out.trim().split('\n')[0]?.trim() || null;
      }
    }
  }

  const meta = { marketplace, installLocation, source, ref, revision };
  const catalogPath = path.posix.join(installLocation, '.claude-plugin', 'marketplace.json');
  const catalogRead = await run(['cat', catalogPath]);
  if (catalogRead.code !== 0) {
    return { ok: false, reason: 'catalog_unreadable', detail: `Could not read ${catalogPath}`, ...meta };
  }
  let catalog: any;
  try { catalog = JSON.parse(catalogRead.out); }
  catch { return { ok: false, reason: 'catalog_unreadable', detail: `Malformed JSON in ${catalogPath}`, ...meta }; }
  if (!catalog || !Array.isArray(catalog.plugins)) {
    return { ok: false, reason: 'catalog_unreadable', detail: `Missing plugins array in ${catalogPath}`, ...meta };
  }

  const coreEntry = catalog.plugins.find((p: any) => p && typeof p === 'object' && p.name === 'hermitd') as Record<string, unknown> | undefined;
  if (!coreEntry) {
    return { ok: false, reason: 'core_entry_missing', detail: `Core plugin 'hermitd' not found in ${catalogPath}`, ...meta };
  }

  const marketplaceVersion = nonEmptyString(coreEntry.version);
  let pluginVersion: string | null = null;
  const pluginSource = nonEmptyString(coreEntry.source);
  if (pluginSource) {
    const pluginDir = path.posix.resolve(installLocation, pluginSource);
    if (!isWithin(installLocation, pluginDir)) {
      return { ok: false, reason: 'plugin_manifest_unreadable', detail: `Core plugin source '${pluginSource}' escapes marketplace directory`, ...meta };
    }
    const manifestPath = path.posix.join(pluginDir, '.claude-plugin', 'plugin.json');
    const manifestRead = await run(['cat', manifestPath]);
    if (manifestRead.code !== 0) {
      return { ok: false, reason: 'plugin_manifest_unreadable', detail: `Could not read ${manifestPath}`, ...meta };
    }
    let manifest: any;
    try { manifest = JSON.parse(manifestRead.out); }
    catch { return { ok: false, reason: 'plugin_manifest_unreadable', detail: `Malformed JSON in ${manifestPath}`, ...meta }; }
    pluginVersion = nonEmptyString(manifest?.version);
    if (!pluginVersion) {
      return { ok: false, reason: 'version_missing', detail: `Missing version in ${manifestPath}`, ...meta };
    }
  }

  if (pluginVersion && marketplaceVersion && pluginVersion !== marketplaceVersion) {
    return {
      ok: false,
      reason: 'version_conflict',
      detail: `marketplace.json (${marketplaceVersion}) disagrees with plugin.json (${pluginVersion})`,
      ...meta,
    };
  }

  const version = pluginVersion ?? marketplaceVersion ?? '';
  if (!version || !STRICT_SEMVER.test(version)) {
    return {
      ok: false,
      reason: 'version_missing',
      detail: version ? `Malformed core version '${version}' in marketplace catalog` : 'Core plugin version is missing from marketplace catalog',
      ...meta,
    };
  }

  return {
    ok: true,
    candidate: {
      ...meta,
      version,
      marketplaceVersion,
      pluginVersion,
    },
  };
}

/** Human-readable candidate summary for plan output and error messages. */
export function formatCoreCandidate(candidate: CoreCandidate): string {
  const parts = [`marketplace ${candidate.marketplace}`];
  if (candidate.ref) parts.push(`ref ${candidate.ref}`);
  if (candidate.revision) parts.push(`rev ${candidate.revision.slice(0, 9)}`);
  else if (candidate.source) parts.push(candidate.source);
  return `v${candidate.version} (${parts.join(', ')})`;
}

/**
 * Serialize host-side marketplace refresh + version check + plugin update across
 * concurrent `hermitd update` runs sharing the same marketplace checkout.
 */
export async function withHostMarketplaceLock<T>(
  marketplace: string,
  fn: () => Promise<T>,
  options: { required?: boolean; waitMs?: number } = {},
): Promise<T> {
  const dir = registryDir(marketplace);
  let lockPath = '';
  let acquired = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    lockPath = path.join(dir, 'marketplace-update.lock');
    acquired = acquireLockWithWait(lockPath, options.waitMs ?? 30_000);
  } catch (error) {
    if (options.required) throw new Error(`Could not acquire marketplace lock for '${marketplace}': ${(error as Error).message}`);
    return fn();
  }
  if (!acquired) {
    if (options.required) throw new Error(`Timed out waiting for marketplace lock on '${marketplace}'`);
    return fn();
  }
  try {
    return await fn();
  } finally {
    releaseLock(lockPath);
  }
}
