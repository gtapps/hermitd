// Analyzer for the hermit-evolve skill. Computes the deterministic
// comparisons the skill would otherwise do in-context (version gap, the
// bounded CHANGELOG slice, new config keys, and changed templates/bin)
// and emits one JSON "plan" to stdout. The skill
// acts on the plan instead of reading and diffing whole files itself.
//
// Also computes sibling hermit plans (registry-driven from _hermit_versions)
// so Step 7 doesn't rely on in-context LLM detection.
//
// Bounded writes in the hermit's state tree: leftover-check declaration record. Fail-open: always exits 0; problems are recorded in
// the `errors` array (objects of {code, message}), never thrown. No stdin
// (skill-invoked, like doctor-check.ts / resolve-outbound-channel.ts).
//
// Usage: bun evolve-plan.ts [hermit-dir]
//                           [--plugin-list-json=<path>] [--plugin-root=<path>]
//
// --plugin-list-json: inject claude plugin list --json output from a file (for
//   tests / when the main loop pre-resolves it). When absent, the script spawns
//   `claude plugin list --json` itself.
// --plugin-root: plan against another core copy (tests). When absent, the plan
//   judges and reads the copy this file runs from.
//
// Plan mode also records the gap's `**Leftover check:**` lines in
// state/leftover-declarations.json for Step 7b, removing the record when there are none.
// A failed record write is skipped: it costs only the Fix's declarations.
//
// Usage: bun evolve-plan.ts <hermit-dir> leftover-check  ({"subjects":[...]} JSON on stdin)
//        bun evolve-plan.ts <hermit-dir> leftover-check --saved
//   Step 7b candidate discovery (lib/evolve-leftover-check.ts). It changes no operator
//   file; a check with candidates or context-filtered lines records its concrete subjects
//   with the plan's declarations in state/leftover-check.json. `--saved` re-runs that
//   record, adding its `declarations` to the output, or prints
//   {"status":"none","reason":"no_saved_subjects"}. Unlike the plan mode, it exits 1
//   with {"error":...} on bad input or failure.
//
// Every mode pins <hermit-dir> to this project's state dir (lib/cc-compat.ts
// assertStateDir): the sealed `Bash(bun */scripts/evolve-plan.ts*)` grant covers every
// argument, and these modes write state files and print operator file lines. Plan mode
// reports a foreign dir through `errors`; leftover-check exits 1 with foreign_state_dir.

import fs from 'node:fs';
import path from 'node:path';

import { leftoverCheck, leftoverDeclarations, parseSubjects, readSavedCheck, recordDeclarations, saveCheck, savedInputPath } from './lib/evolve-leftover-check';
import { emitJson, exitError, readStdin, writeStdout } from './lib/cli';
import { assertStateDir, pinStateDirOrExit } from './lib/cc-compat';

import { sha256 } from './lib/hash';
import { cmpSemver } from './lib/semver';
import { loadedCoreUnpinned } from './lib/core-pin';
import { newConfigKeys, isPlainObject } from './lib/evolve-config';
import { seedTemplateManifest, type PristineBaseline } from './lib/pristine-baseline';
import { appendEvent, current, isTerminal, join, mint, parseActor, pendingFinalize, readReceipt, updateAttempt } from './lib/upgrade-attempt';
import { finalize, writeSnapshot } from './evolve-finalize';
import { changelogEntries } from './lib/upgrade-steps';
import { planLedger, type StepSource } from './lib/upgrade-ledger';
import { auditMessages, isEnglish, readMessagesFile } from './lib/messages';
import { writeFileAtomic } from './lib/md-write';

type Json = any;

type FileClass = 'missing' | 'unmodified' | 'customized-kept' | 'conflict';
interface ClassifiedFile {
  name: string; class: FileClass; boot_critical?: boolean; bootstrap?: boolean;
  // Absolute path to the recorded baseline CONTENT (state/pristine/<key>), when
  // manifest-seed kept one. Docker migration steps diff it against the
  // operator's copy to migrate their hunks.
  base_path?: string;
  theirs_path?: string;
}

interface SiblingPlanEntry {
  name: string;
  install_path: string;
  from: string;
  to: string;
  up_to_date: boolean;
  changelog_slice?: string;
  changelog_versions?: string[];
}

const TEMPLATE_FILES = [
  'PROPOSAL.md.template',
];

function readJSON(p: string): Json {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function readTemplateManifestFiles(manifestPath: string): Record<string, { sha256: string }> {
  const raw = readJSON(manifestPath);
  if (!isPlainObject(raw) || !isPlainObject(raw.files)) {
    throw new Error('template-manifest.json: missing or invalid `files` object');
  }
  const badKeys = Object.entries(raw.files).filter(
    ([, v]: [string, any]) => !isPlainObject(v) || typeof v.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(v.sha256)
  ).map(([k]) => k);
  if (badKeys.length > 0) {
    throw new Error(`template-manifest.json: invalid sha256 in: ${badKeys.join(', ')}`);
  }
  return raw.files as Record<string, { sha256: string }>;
}

// Strip trailing whitespace for equality comparison (a trailing newline must
// not register as a content change).
function normTrailing(s: string): string {
  return s.replace(/\s+$/, '');
}

export function resolveChangelogRoot(slice: string, pluginRoot: string): string {
  return slice.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|<plugin_root>/g, () => pluginRoot);
}

// Slice of CHANGELOG.md entries in the half-open range (from, to], oldest-first.
// Headers look like "## [1.1.7] - 2026-05-31". Each entry spans from its header
// to the line before the next header. This is the read that replaces a full
// 47K-token CHANGELOG read and dodges the Read tool's 2000-line truncation.
function changelogSlice(text: string, from: string, to: string | null) {
  const inRange = changelogEntries(text).filter(({ version }) =>
    version !== 'Unreleased' && cmpSemver(from, version) < 0 && (to === null || cmpSemver(version, to) <= 0));
  inRange.sort((a, b) => cmpSemver(a.version, b.version));
  return { slice: inRange.map(entry => entry.text).join('\n\n'), versions: inRange.map(entry => entry.version) };
}

// 3-way classify a single file (already-read buffers) against the manifest
// baseline. Returns null when on-disk is byte-identical to upstream (nothing to
// do). dstBuf null -> `missing`. manifestKey is the lookup key in manifestFiles.
function classifyOne(
  name: string,
  srcBuf: Buffer,
  dstBuf: Buffer | null,
  manifestFiles: Record<string, { sha256: string }> | null,
  manifestKey: string,
  bootCritical: boolean,
): ClassifiedFile | null {
  // on-disk absent -> restore unconditionally (deleted wrapper / fresh install)
  if (dstBuf === null) {
    const e: ClassifiedFile = { name, class: 'missing' };
    if (bootCritical) e.boot_critical = true;
    return e;
  }

  // on-disk identical to upstream -> nothing to do
  if (srcBuf.equals(dstBuf)) return null;

  // on-disk differs from upstream -> 3-way classify via manifest baseline
  const baseline = manifestFiles ? manifestFiles[manifestKey] : null;

  let cls: FileClass;
  if (baseline == null) {
    // No manifest entry (bootstrap or file added after last hatch) ->
    // treat baseline as on-disk (seed-as-unmodified): safe to overwrite.
    cls = 'unmodified';
  } else {
    const onDiskHash = sha256(dstBuf);
    const baseHash = baseline.sha256;
    if (onDiskHash === baseHash) {
      cls = 'unmodified';          // operator never touched it; template moved
    } else {
      const upstreamHash = sha256(srcBuf);
      if (upstreamHash === baseHash) {
        cls = 'customized-kept';   // operator edited; template didn't change
      } else {
        cls = 'conflict';          // both sides diverged
      }
    }
  }

  const e: ClassifiedFile = { name, class: cls };
  if (bootCritical) e.boot_critical = true;
  return e;
}

// Classify each managed file against the pristine-baseline manifest.
//
// manifestFiles: the `files` map from state/template-manifest.json, or null
//   when the manifest is absent (bootstrap run — treat baseline as on-disk).
// keyPrefix:     path prefix used as the manifest key ("templates" or "bin").
// bootCritical:  true for bin/ wrappers (stale = broken hermit).
//
// Only files that need attention (on-disk absent or on-disk != upstream) are
// returned. Source missing -> skip (nothing to sync), same as before.
function classifyFiles(
  srcDir: string,
  dstDir: string,
  names: string[],
  manifestFiles: Record<string, { sha256: string }> | null,
  keyPrefix: string,
  bootCritical: boolean,
): ClassifiedFile[] {
  const result: ClassifiedFile[] = [];
  for (const name of names) {
    let srcBuf: Buffer;
    try {
      srcBuf = fs.readFileSync(path.join(srcDir, name));
    } catch {
      continue; // source missing -> nothing to sync
    }

    let dstBuf: Buffer | null;
    try {
      dstBuf = fs.readFileSync(path.join(dstDir, name));
    } catch {
      dstBuf = null;
    }

    const e = classifyOne(name, srcBuf, dstBuf, manifestFiles, `${keyPrefix}/${name}`, bootCritical);
    if (e) result.push(e);
  }
  return result;
}

function readVerifiedPristine(pristinePath: string, recordedHash: string): Buffer | null {
  try {
    const pristine = fs.readFileSync(pristinePath);
    return sha256(pristine) === recordedHash ? pristine : null;
  } catch {
    return null;
  }
}

// F1 — classify the deployed docker entrypoint. It is now placeholder-free
// (rendered == upstream byte-for-byte), so it joins the manifest system exactly
// like a boot-critical bin/ wrapper. Upstream is `<name>.template`; on-disk is
// the suffix-stripped file at project root. Returns null when the project has no
// deployed entrypoint (don't create docker files in a non-docker project).
function classifyDockerEntrypoint(
  stDir: string,
  projectRoot: string,
  hermitDir: string,
  manifestFiles: Record<string, { sha256: string }> | null,
): ClassifiedFile | null {
  let srcBuf: Buffer;
  try {
    srcBuf = fs.readFileSync(path.join(stDir, 'docker', 'docker-entrypoint.hermit.sh.template'));
  } catch {
    return null; // no upstream entrypoint template -> nothing to manage
  }
  let dstBuf: Buffer;
  try {
    dstBuf = fs.readFileSync(path.join(projectRoot, 'docker-entrypoint.hermit.sh'));
  } catch {
    return null; // no deployed entrypoint -> project isn't docker-deployed
  }
  const e = classifyOne(
    'docker-entrypoint.hermit.sh', srcBuf, dstBuf,
    manifestFiles, 'docker/docker-entrypoint.hermit.sh', true,
  );
  // Per-file bootstrap: the global manifest can exist (templates/bin seeded) while
  // the docker baseline is absent — it is recorded only by /docker-setup. With no
  // baseline, classifyOne falls back to `unmodified` (would overwrite silently),
  // but we cannot actually tell an operator edit from an old upstream version. Flag
  // it so Step 5c writes a one-time recovery .bak before overwriting. Only matters
  // when on-disk differs from upstream (e !== null); identical files return null.
  const hasBaseline = e !== null && manifestFiles != null
    && manifestFiles['docker/docker-entrypoint.hermit.sh'] != null;
  if (e !== null && !hasBaseline) e.bootstrap = true;

  // Expose the baseline content when manifest-seed kept a copy AND its bytes
  // still hash to the recorded baseline. Without it the runner sees ours and
  // theirs but no base, so it cannot tell an operator line from an old-upstream
  // one and Step 5c stays on the replace + .bak path. An *unverified* copy is
  // worse than none: Step 5c diffs against it and never re-checks the hash, so a
  // stale one (manifest re-seeded, the copy left at the previous version) reads
  // every intervening upstream line as an operator hunk and migrates upstream
  // code into the sidecar. A mismatch — or no manifest entry at all, the
  // `bootstrap` case — falls back to replace + .bak.
  if (e !== null && hasBaseline) {
    const basePath = path.join(
      hermitDir, 'state', 'pristine', 'docker', 'docker-entrypoint.hermit.sh');
    const recorded = manifestFiles!['docker/docker-entrypoint.hermit.sh'].sha256;
    if (readVerifiedPristine(basePath, recorded) !== null) e.base_path = basePath;
  }
  return e;
}

// Registered sibling names are the registry keys other than core.
function getRegisteredNames(config: Json): string[] {
  const versions: Record<string, string> = isPlainObject(config._hermit_versions)
    ? config._hermit_versions
    : {};
  return Object.keys(versions).filter(n => n !== 'hermitd');
}

// Safe realpath: returns p unchanged if the path can't be resolved (ENOENT etc.)
function safeRealpath(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}

// Load the claude plugin list --json inventory.
// pluginListJsonPath: read from file when provided (tests / main-loop injection).
// When absent, spawns `claude plugin list --json` directly.
// Returns {list, error} — list is [] and error is set on any failure.
function loadPluginList(pluginListJsonPath: string | null): { list: any[]; error?: string } {
  if (pluginListJsonPath) {
    try {
      const text = fs.readFileSync(pluginListJsonPath, 'utf8');
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) return { list: [], error: 'plugin-list-json is not a JSON array' };
      return { list: parsed };
    } catch (e: any) {
      return { list: [], error: `failed to read --plugin-list-json: ${e.message}` };
    }
  }

  try {
    const proc = Bun.spawnSync(['claude', 'plugin', 'list', '--json'], {
      env: process.env as Record<string, string>,
    });
    if (proc.exitCode !== 0) {
      const stderr = proc.stderr ? proc.stderr.toString().trim() : '';
      return { list: [], error: `claude plugin list exited ${proc.exitCode}${stderr ? ': ' + stderr : ''}` };
    }
    const text = proc.stdout.toString();
    let parsed: any;
    try { parsed = JSON.parse(text); } catch (e: any) {
      return { list: [], error: `claude plugin list output not valid JSON: ${e.message}` };
    }
    if (!Array.isArray(parsed)) return { list: [], error: 'claude plugin list output is not a JSON array' };
    return { list: parsed };
  } catch (e: any) {
    return { list: [], error: `failed to spawn claude plugin list: ${e.message}` };
  }
}

// Extract the plugin name from a plugin id (format: "name@marketplace").
function _pluginName(id: string): string {
  return id.split('@')[0];
}

// Find the project-effective entry for `name` in a pre-filtered plugin slice.
// Scope precedence: local > project — the same order resolve-siblings.ts applies
// (its header, "local overrides project"), matching Claude Code's own settings
// layering where .local sits on top of the committed layer.
function resolveProjectEffectivePlugin(projectEffective: any[], name: string): any | null {
  const candidates = projectEffective.filter(e => _pluginName(String(e.id || '')) === name);
  const byScope = (scope: string) => candidates.find(e => e.scope === scope);
  return byScope('local') ?? byScope('project') ?? null;
}

// Compute per-sibling plan entries from _hermit_versions and the plugin list.
// Registered siblings (keys in _hermit_versions minus 'hermitd') are
// the authoritative membership set. The plugin list is used for path resolution only.
function computeSiblings(
  config: Json,
  pluginList: any[],
  projectRoot: string,
  siblingWarnings: string[],
): { siblings: SiblingPlanEntry[]; siblings_path_unresolved: string[]; siblings_detected_unregistered: string[]; stepSources: StepSource[] } {
  const stepSources: StepSource[] = [];
  const siblings: SiblingPlanEntry[] = [];
  const siblings_path_unresolved: string[] = [];
  const siblings_detected_unregistered: string[] = [];

  const versions: Record<string, string> = isPlainObject(config._hermit_versions)
    ? { ...config._hermit_versions }
    : {};
  const registeredNames = getRegisteredNames(config);
  // CHANGELOG 1623 guard: pre-filter once to enabled project/local entries for this project.
  const realRoot = safeRealpath(projectRoot);
  const projectEffective = pluginList.filter(e =>
    e.enabled === true &&
    (e.scope === 'project' || e.scope === 'local') &&
    safeRealpath(String(e.projectPath || '')) === realRoot
  );

  for (const name of registeredNames) {
    const entry = resolveProjectEffectivePlugin(projectEffective, name);
    if (!entry) {
      siblings_path_unresolved.push(name);
      continue;
    }

    const installPath: string = String(entry.installPath || '');
    if (!installPath) {
      siblings_path_unresolved.push(name);
      continue;
    }

    const from = String(versions[name] || '0.0.0');

    // Read sibling's installed version from its plugin.json
    let to: string | null = null;
    try {
      const pj = readJSON(path.join(installPath, '.claude-plugin', 'plugin.json'));
      to = typeof pj.version === 'string' ? pj.version : null;
    } catch {
      siblings_path_unresolved.push(name);
      continue;
    }

    if (to === null) {
      siblings_path_unresolved.push(name);
      continue;
    }

    // Downgrade guard: from > to. Treat as no-gap (don't bump), surface as warning.
    const gap = cmpSemver(from, to);
    const upToDate = gap >= 0; // from >= to -> nothing to upgrade
    if (gap > 0) {
      siblingWarnings.push(`${name}: installed=${to} < config=${from} (downgrade — skipping bump)`);
    }

    const sibling: SiblingPlanEntry = { name, install_path: installPath, from, to, up_to_date: upToDate };

    // A settled sibling's entries can still supply an answered deferral.
    try {
      const cl = fs.readFileSync(path.join(installPath, 'CHANGELOG.md'), 'utf8');
      stepSources.push({ plugin: name, root: installPath, from, to, changelog: cl });
      if (!upToDate) {
        const { slice, versions: vers } = changelogSlice(cl, from, to);
        sibling.changelog_slice = resolveChangelogRoot(slice, installPath);
        sibling.changelog_versions = vers;
      }
    } catch {
      if (!upToDate) siblingWarnings.push(`${name}: CHANGELOG.md unreadable at ${installPath}`);
    }

    siblings.push(sibling);
  }

  // Detect project-effective hermit plugins not in the registry (opt-in opportunity).
  // "Hermit" = name contains "hermit" but is NOT "hermitd".
  const registeredSet = new Set(registeredNames);
  const effectiveHermitNames = new Set<string>();
  for (const e of projectEffective) {
    const n = _pluginName(String(e.id || ''));
    if (n !== 'hermitd' && n.includes('hermit')) {
      effectiveHermitNames.add(n);
    }
  }
  for (const n of effectiveHermitNames) {
    if (!registeredSet.has(n)) {
      siblings_detected_unregistered.push(n);
    }
  }

  return { siblings, siblings_path_unresolved, siblings_detected_unregistered, stepSources };
}

function runtimeBlock(pluginRoot: string, plugin: Json): { reason: string; detail: object } | undefined {
  const claudeRange = plugin?.engines?.['claude-code'];
  if (typeof claudeRange === 'string') {
    let version: string | undefined;
    try {
      const result = Bun.spawnSync(['claude', '--version'], { stderr: 'ignore' });
      if (result.exitCode === 0) version = result.stdout.toString().trim().match(/^v?(\d+\.\d+\.\d+)/)?.[1];
    } catch { /* An unknown host version does not block a plan. */ }
    if (version && !Bun.semver.satisfies(version, claudeRange)) {
      return { reason: 'claude_code_below_floor', detail: { version, required: claudeRange } };
    }
  }
  let bunRange: unknown;
  try { bunRange = readJSON(path.join(pluginRoot, '.claude-plugin', 'hermit-meta.json')).required_bun_version; }
  catch { /* Older plugin copies may omit the metadata. */ }
  if (typeof bunRange === 'string' && !Bun.semver.satisfies(Bun.version, bunRange)) {
    return { reason: 'bun_below_floor', detail: { version: Bun.version, required: bunRange } };
  }
}

function buildPlan({ hermitDir, pluginRoot, pluginListJsonPath }: {
  hermitDir: string;
  pluginRoot: string;
  pluginListJsonPath?: string | null;
}): Json {
  const errors: Json[] = [];
  const plan: Json = { errors, steps: [], needs_model: false };
  const sources: StepSource[] = [];

  const configPath = path.join(hermitDir, 'config.json');
  let config: Json;
  try {
    config = readJSON(configPath);
  } catch (e: any) {
    if (e && e.code === 'ENOENT') {
      errors.push({ code: 'no_config', message: 'config.json not found' });
    } else if (e && e.name === 'SyntaxError') {
      errors.push({ code: 'config_json_invalid', message: `config.json is not valid JSON: ${e.message}` });
    } else {
      errors.push({ code: 'config_unreadable', message: `config.json unreadable: ${e.message}` });
    }
    return plan;
  }

  let to: string | null = null;
  let plugin: Json;
  try {
    plugin = readJSON(path.join(pluginRoot, '.claude-plugin', 'plugin.json'));
    to = plugin.version || null;
  } catch (e: any) {
    errors.push({ code: 'plugin_json_unreadable', message: e.message });
  }
  const from = (isPlainObject(config._hermit_versions) && config._hermit_versions['hermitd']) || '0.0.0';
  plan.from = from;
  plan.to = to;
  plan.up_to_date = to != null && cmpSemver(from, to) >= 0;
  // Config stamped AHEAD of the loaded plugin: this session loaded a stale install copy,
  // not a hermit awaiting an upgrade. `up_to_date` deliberately collapses "ahead" into
  // "current", so it cannot carry this — and `work_pending` can still be true here via a
  // sibling gap, which would walk the runner into Step 7's
  // migrations and then Step 9, where finalizing with the older `to` would downgrade the
  // applied stamp without reversing anything. Separate blocking field, consumed by the
  // skill's Version check BEFORE any step runs.
  plan.loaded_core_older_than_applied = to != null && cmpSemver(from, to) > 0;
  // The loaded core is not the copy this project's next start loads (a sibling's dependency
  // range or a `/plugin` session fetched it), so its stamp would name a version that never runs.
  plan.loaded_core_unpinned = loadedCoreUnpinned(hermitDir, pluginRoot);

  try {
    const cl = fs.readFileSync(path.join(pluginRoot, 'CHANGELOG.md'), 'utf8');
    sources.push({ plugin: 'hermitd', root: pluginRoot, from, to, changelog: cl });
    const { slice, versions } = changelogSlice(cl, from, to);
    plan.changelog_slice = resolveChangelogRoot(slice, pluginRoot);
    plan.changelog_versions = versions;
  } catch (e: any) {
    errors.push({ code: 'changelog_unreadable', message: e.message });
  }

  try {
    const tmpl = readJSON(path.join(pluginRoot, 'state-templates', 'config.json.template'));
    plan.new_config_keys = newConfigKeys(tmpl, config);
  } catch (e: any) {
    errors.push({ code: 'config_template_unreadable', message: e.message });
  }

  // Read pristine-baseline manifest. Absence = bootstrap run.
  const manifestPath = path.join(hermitDir, 'state', 'template-manifest.json');
  let manifestFiles: Record<string, { sha256: string }> | null = null;
  try {
    manifestFiles = readTemplateManifestFiles(manifestPath);
  } catch (e: any) {
    if (e && e.code === 'ENOENT') {
      plan.manifest_bootstrap = true;
    } else {
      const code = e && e.name === 'SyntaxError' ? 'manifest_parse_error' : 'manifest_invalid';
      errors.push({ code, message: e.message });
      return plan;
    }
  }

  const stDir = path.join(pluginRoot, 'state-templates');
  plan.templates_changed = classifyFiles(stDir, path.join(hermitDir, 'templates'), TEMPLATE_FILES, manifestFiles, 'templates', false);

  const binSrc = path.join(stDir, 'bin');
  let binNames: string[] = [];
  try {
    binNames = fs.readdirSync(binSrc, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => d.name);
  } catch (e) {
    // no bin dir in source -> nothing to sync (not an operator-facing error)
  }
  plan.bin_changed = classifyFiles(binSrc, path.join(hermitDir, 'bin'), binNames, manifestFiles, 'bin', true);

  // Classify only the placeholder-free Docker entrypoint.
  const projectRoot = path.resolve(hermitDir, '..');
  try {
    plan.docker_entrypoint = classifyDockerEntrypoint(stDir, projectRoot, hermitDir, manifestFiles);
  } catch (e: any) {
    plan.docker_entrypoint = null;
    errors.push({ code: 'docker_entrypoint_classify_failed', message: e.message });
  }
  // Sibling hermit plans — registry-driven from _hermit_versions.
  // Plugin list load failures are non-fatal: core upgrade proceeds; siblings[] will be empty.
  const siblingWarnings: string[] = [];
  const { list: pluginList, error: pluginListError } = loadPluginList(pluginListJsonPath ?? null);
  if (pluginListError) {
    siblingWarnings.push(`plugin-list unavailable: ${pluginListError}`);
  }

  const siblingResult = computeSiblings(config, pluginList, projectRoot, siblingWarnings);
  plan.siblings = siblingResult.siblings;
  plan.siblings_path_unresolved = siblingResult.siblings_path_unresolved;
  plan.siblings_detected_unregistered = siblingResult.siblings_detected_unregistered;
  if (siblingWarnings.length > 0) plan.siblings_warnings = siblingWarnings;

  // Unassessed siblings keep the runner active so it can surface warnings.
  const siblingWorkNeeded = plan.siblings.some((s: SiblingPlanEntry) => !s.up_to_date);
  const siblingsUnassessed =
    plan.siblings_path_unresolved.length > 0 || (plan.siblings_warnings?.length ?? 0) > 0;
  plan.work_pending = !plan.up_to_date || siblingWorkNeeded || siblingsUnassessed;

  const { steps, hashDrift } = planLedger(hermitDir, [...sources, ...siblingResult.stepSources]);
  plan.steps = steps;
  if (hashDrift.length) plan.step_hash_drift = hashDrift.map(step => step.id);
  if (steps.length) plan.work_pending = true;
  const remaining = [...plan.templates_changed, ...plan.bin_changed].some(entry => entry.class === 'customized-kept') ||
    (plan.docker_entrypoint && plan.docker_entrypoint.class !== 'unmodified');
  const messages = isEnglish(config.language) ? null : auditMessages(readMessagesFile(hermitDir), config.language);
  plan.messages_pending = !!(messages && (messages.missing.length + messages.stale.length + messages.invalid.length));
  plan.needs_model = steps.some(step => step.kind === 'prose' || step.marker === 'leftover_check') ||
    !!remaining || plan.messages_pending;

  const runtime = runtimeBlock(pluginRoot, plugin);
  if (runtime) {
    plan.blocked = runtime.reason;
    plan.blocked_detail = runtime.detail;
  }
  return plan;
}

function writeChanged(file: string, bytes: Buffer, mode?: number): boolean {
  try { if (fs.readFileSync(file).equals(bytes)) return false; } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = fs.statSync(file, { throwIfNoEntry: false });
  writeFileAtomic(file, bytes, mode ?? (existing ? existing.mode & 0o777 : undefined));
  return true;
}

interface ApplyReceipt {
  applied: { file: string; outcome: string }[];
  remaining: { file: string; class: string; base_path: string | null; theirs_path: string | null; merged_path: string | null; bak: string | null }[];
}
export function applyEvolve(dir: string, pluginRoot: string, pluginListJsonPath?: string,
  plan = buildPlan({ hermitDir: dir, pluginRoot, pluginListJsonPath }), only?: 'entrypoint',
): ApplyReceipt {
  if (plan.errors.length) throw new Error(plan.errors.map((error: Json) => error.code + ':' + error.message).join('; '));
  const stDir = path.join(pluginRoot, 'state-templates'), project = path.dirname(dir);
  const manifestPath = path.join(dir, 'state/template-manifest.json');
  const manifest = fs.existsSync(manifestPath) ? readTemplateManifestFiles(manifestPath) : {};
  const pristine: PristineBaseline[] = [];
  const receipt: ApplyReceipt = { applied: [], remaining: [] };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const note = (file: string, outcome: string) => receipt.applied.push({ file, outcome });
  const seed = (key: string, buf: Buffer) => {
    if (manifest[key]?.sha256 !== sha256(buf)) pristine.push({ key, buf });
  };
  const backup = (name: string, source: string) => {
    const dest = path.join(dir, 'state', name + '.' + stamp + '.bak');
    writeChanged(dest, fs.readFileSync(source));
    return dest;
  };
  const remain = (entry: Json, file: string) => receipt.remaining.push({
    file, class: entry.class ?? entry.status, base_path: entry.base_path ?? null,
    theirs_path: entry.theirs_path ?? null, merged_path: null, bak: null,
  });
  for (const [prefix, entries] of [['templates', plan.templates_changed], ['bin', plan.bin_changed]] as const) {
    for (const entry of only ? [] : entries) {
      const key = prefix + '/' + entry.name, dest = path.join(dir, key);
      const upstream = fs.readFileSync(path.join(stDir, prefix === 'bin' ? 'bin' : '', entry.name));
      if (entry.class === 'customized-kept') { remain(entry, key); continue; }
      if (prefix === 'templates' && entry.class === 'conflict') {
        if (writeChanged(dest + '.new', upstream)) note(key, 'parked-new');
        continue;
      }
      if (fs.existsSync(dest) && (plan.manifest_bootstrap || entry.class === 'conflict')) writeChanged(dest + '.bak', fs.readFileSync(dest));
      if (writeChanged(dest, upstream, prefix === 'bin' ? 0o755 : undefined)) note(key, entry.class === 'missing' ? 'restored' : 'refreshed');
      if (prefix === 'bin') fs.chmodSync(dest, 0o755);
      seed(key, upstream);
    }
  }
  const entrypoint = plan.docker_entrypoint;
  if (entrypoint) {
    const name = entrypoint.name, dest = path.join(project, name);
    if (entrypoint.class !== 'unmodified') remain(entrypoint, name);
    else {
      if (entrypoint.bootstrap || plan.manifest_bootstrap) backup(name, dest);
      const upstream = fs.readFileSync(path.join(stDir, 'docker', name + '.template'));
      if (writeChanged(dest, upstream, 0o755)) note(name, 'refreshed');
      fs.chmodSync(dest, 0o755);
      seed('docker/' + name, upstream);
    }
  }
  // Raw copies can already equal upstream after an interrupted seed.
  const raw = [
    ...(only ? [] : [
      ...TEMPLATE_FILES.map(name => ({ key: 'templates/' + name, source: path.join(stDir, name), dest: path.join(dir, 'templates', name) })),
      ...(fs.existsSync(path.join(stDir, 'bin')) ? fs.readdirSync(path.join(stDir, 'bin'), { withFileTypes: true }).filter(file => file.isFile())
        .map(file => ({ key: 'bin/' + file.name, source: path.join(stDir, 'bin', file.name), dest: path.join(dir, 'bin', file.name) })) : []),
    ]),
    { key: 'docker/docker-entrypoint.hermit.sh', source: path.join(stDir, 'docker/docker-entrypoint.hermit.sh.template'), dest: path.join(project, 'docker-entrypoint.hermit.sh') },
  ];
  for (const file of raw) {
    if (!fs.existsSync(file.source) || !fs.existsSync(file.dest)) continue;
    const upstream = fs.readFileSync(file.source);
    if (fs.readFileSync(file.dest).equals(upstream) && manifest[file.key]?.sha256 !== sha256(upstream)
      && !pristine.some(entry => entry.key === file.key)) {
      seed(file.key, upstream); note(file.key, 'baseline-seeded');
    }
  }
  if (pristine.length) seedTemplateManifest(dir, plan.to, pristine);
  return receipt;
}

function parseArgs(argv: string[]) {
  let hermitDir: string | null = null;
  let pluginListJsonPath: string | null = null;
  let pluginRoot: string | null = null;
  for (const a of argv) {
    if (a.startsWith('--plugin-list-json=')) pluginListJsonPath = a.slice('--plugin-list-json='.length);
    else if (a.startsWith('--plugin-root=')) pluginRoot = a.slice('--plugin-root='.length);
    else if (!a.startsWith('--') && hermitDir === null) hermitDir = a;
  }
  return { hermitDir: hermitDir || '.hermit', pluginListJsonPath, pluginRoot };
}

function selectAttempt(dir: string, id?: string): string {
  if (id) return join(dir, id)?.attempt_id ?? exitError('unknown_attempt');
  const attempt = current(dir);
  if (attempt && !isTerminal(attempt)) return attempt.attempt_id;
  return mint(dir, { source: 'evolve', requested_by: parseActor(process.env.HERMIT_UPGRADE_ACTOR) ?? undefined }).attempt_id;
}

function recordPlan(dir: string, id: string, plan: Json): void {
  plan.attempt_id = id;
  if (typeof plan.from === 'string' && typeof plan.to === 'string') {
    updateAttempt(dir, id, attempt => {
      if (!attempt.targets.some(target => target.plugin === 'hermitd')) {
        attempt.targets.push({ plugin: 'hermitd', from: plan.from, to: plan.to });
      }
    });
  }
  const blocked = plan.blocked ?? (plan.errors.length ? 'plan_error'
    : plan.loaded_core_unpinned ? 'loaded_core_unpinned'
      : plan.loaded_core_older_than_applied ? 'loaded_core_older_than_applied' : null);
  if (blocked) {
    plan.blocked = blocked;
    appendEvent(dir, id, 'blocked', { reason: blocked, detail: plan.blocked_detail ?? plan.errors });
  } else {
    if (plan.work_pending) {
      const snapshot = writeSnapshot(dir, plan.to, id);
      if (snapshot.reason === 'snapshot_failed') {
        plan.blocked = 'plan_error';
        appendEvent(dir, id, 'blocked', { reason: 'plan_error', detail: 'upgrade_snapshot_failed' });
        return;
      }
    }
    const notes = new Set(readReceipt(dir, id).filter(event => event.event === 'note').map(event => event.text));
    for (const stepId of plan.step_hash_drift ?? []) {
      const text = `The completed upgrade instruction ${stepId} changed in the changelog.`;
      if (notes.has(text)) continue;
      appendEvent(dir, id, 'note', {
        source: stepId.split('#')[0], text, operator_action: false, host_command: false, maintainer_only: true,
      });
    }
    if (!plan.work_pending) appendEvent(dir, id, 'no_work', { reason: 'up_to_date' });
    else appendEvent(dir, id, 'plan', {
      from: plan.from, to: plan.to, work_pending: plan.work_pending,
      needs_model: plan.needs_model, steps_pending: plan.steps.length,
    });
  }
}

function reconcileFinalize(dir: string, id: string, pluginRoot: string, plan: Json): boolean {
  const pending = pendingFinalize(readReceipt(dir, id));
  if (!pending || plan.from !== pending.requested || plan.to !== pending.requested ||
      plan.errors.length || plan.blocked || plan.loaded_core_unpinned || plan.loaded_core_older_than_applied) return false;
  const result = finalize({ hermitDir: dir, core: pending.requested, pluginRoot, attemptId: id, siblings: [] });
  plan.attempt_id = id;
  if (!result.ok) plan.blocked = 'finalize_failed';
  return true;
}

export { buildPlan, recordPlan, reconcileFinalize, cmpSemver, changelogSlice, newConfigKeys, classifyFiles, classifyDockerEntrypoint };
export type { ClassifiedFile, FileClass };

if (import.meta.main) {
  // The copy this file runs from is the loaded core. Never take CLAUDE_PLUGIN_ROOT from the
  // environment: a session an older hermitd-start launched carries the marketplace checkout there,
  // which no pin names, so the pin check would block every upgrade and the plan would read
  // another copy's files.
  const ownRoot = path.resolve(import.meta.dir, '..');
  const args = process.argv.slice(2);
  const attemptFlag = args.indexOf('--attempt');
  const explicitAttempt = attemptFlag < 0 ? undefined : args.splice(attemptFlag, 2)[1];
  if (attemptFlag >= 0 && !explicitAttempt) exitError('missing_attempt');
  if (args[1] === 'apply') {
    const only = args.length === 4 && args[2] === '--only' && args[3] === 'entrypoint' ? 'entrypoint' : undefined;
    if (args.length !== 2 && !only) exitError('unexpected_args');
    const dir = pinStateDirOrExit(args[0]);
    try {
      const id = selectAttempt(dir, explicitAttempt);
      const result = applyEvolve(dir, ownRoot, undefined, undefined, only);
      appendEvent(dir, id, 'apply', { applied: result.applied, remaining: result.remaining, ...(only ? { only } : {}) });
      emitJson(result);
    }
    catch (error) { exitError(error instanceof Error ? error.message : String(error)); }
  }
  const { hermitDir: hermitArg, pluginListJsonPath, pluginRoot: pluginRootArg } = parseArgs(args);
  if (args.filter(a => !a.startsWith('--'))[1] === 'leftover-check') {
    const hermitDir = pinStateDirOrExit(hermitArg);
    if (process.argv.includes('--saved')) {
      if (!fs.existsSync(savedInputPath(hermitDir))) emitJson({ status: 'none', reason: 'no_saved_subjects' });
      let saved!: ReturnType<typeof readSavedCheck>;
      try { saved = readSavedCheck(hermitDir); } catch { exitError('bad_subjects'); }
      try { emitJson({ ...leftoverCheck(hermitDir, saved.subjects), declarations: saved.declarations }); } catch { exitError('check_failed'); }
    }
    let subjects!: ReturnType<typeof parseSubjects>;
    try { subjects = parseSubjects(await readStdin()); } catch { exitError('bad_subjects'); }
    let result!: ReturnType<typeof leftoverCheck>;
    try { result = leftoverCheck(hermitDir, subjects); } catch { exitError('check_failed'); }
    if (result.candidates.length || Object.values(result.context_filtered).some(n => n)) {
      try { saveCheck(hermitDir, subjects); } catch { exitError('save_failed'); }
    }
    emitJson(result);
  }
  const hermitDir = assertStateDir(hermitArg);
  const pluginRoot = pluginRootArg || ownRoot;
  let plan: Json;
  if (!hermitDir) {
    plan = { errors: [{ code: 'foreign_state_dir', message: `state dir must be this project's; got ${hermitArg}` }] };
  } else {
    const id = selectAttempt(hermitDir, explicitAttempt);
    try {
      plan = buildPlan({ hermitDir, pluginRoot, pluginListJsonPath });
    } catch (e: any) {
      plan = { errors: [{ code: 'fatal', message: e.message }] };
    }
    if (!reconcileFinalize(hermitDir, id, pluginRoot, plan)) recordPlan(hermitDir, id, plan);
    // Step 7b reads the gap's declarations from state, so the runner never copies them.
    try {
      recordDeclarations(hermitDir, plan.errors.length ? [] : leftoverDeclarations([{ plugin: 'hermitd', slice: plan.changelog_slice },
        ...plan.siblings.map((s: Json) => ({ plugin: s.name, slice: s.changelog_slice }))]));
    } catch {}
  }
  writeStdout(JSON.stringify(plan, null, 2) + '\n');
  process.exit(0);
}
