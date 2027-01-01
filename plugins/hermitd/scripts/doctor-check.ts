import { isDockerProject } from './lib/host-registry';
import { bunProblem, pathBun } from './lib/host-bun';
import { composeFiles } from './lib/compose-files';
import { readTaskInventory } from './lib/tasks';
import { isLoggingEnabled } from './lib/channel-log';
import { readAccess } from './channel-access';
import { accessPolicy, admitted, destinationsFor, isPerson, may, questionChats, ruleFor, SEND_KINDS, toolGrants } from './lib/access';
import { parseKey } from './lib/conversation-key';
// Fail-open: a failing check records "fail" in its own entry; the orchestrator
// never crashes and the process always exits 0.

import { writeFileAtomic } from './lib/md-write';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';

import { globDir, readFrontmatter } from './lib/frontmatter';
import { accessMarkError, inactiveAccessWarning, validate } from './validate-config';
import { kStr } from './lib/format';
import { costIndexPath, readCostIndex, scanKeepaliveWindow, scanRoutineLedger } from './lib/cost-log';
import { costLogPath, resolveProjection, transcriptDirFor, hasMemory, readableMemoryDir, memoryLocation, memoryNotSaved } from './lib/cc-compat';
import { parseConfigJson, readSettledConfig, readConfigOrNull, readConfigRaw, configExists } from './lib/config-read';
import { resolvePricing, PRICING_VERIFIED } from './lib/pricing';
import { HERMIT_OUTPUT_STYLE, VOICE_FILE_REL, voiceFileExists, resolvePersistedStyle, outputStyleFor } from './lib/voice';
import { claudeStateFile } from './lib/setup-token';
import { readRuntimeJson } from './lib/runtime';
import { overlayHooks } from './lib/settings/overlay-hooks';
import { DIRECT_SEND_CHANNELS, getEnabledChannels, isDict } from './lib/channel-config';
import { APPLY_APPROVED, deploymentState, readApprovalNote } from './lib/approval';
import { expectedAllowlist } from './render-security-overlay';
import { current as currentUpgrade, stalled as upgradeAttemptStalled } from './lib/upgrade-attempt';
import { browserDeployment, browserEnabled, browserHostPlatform, browserHostPrerequisite, browserImageProbe, browserRuntimeMode, systemChrome, type BrowserPrerequisiteOptions } from './lib/browser-runtime';
import { persistentChromeReplaced } from './lib/browser-lease';
import { readiness, type ReadinessOptions } from './lib/transcription';
import { bypassAccepted } from './lib/bypass-acceptance';
import { isContainer, managedFloorApplies, MANAGED_SECURITY_SETTINGS } from './lib/container';
import { readChannelToken, channelStateDir } from './lib/channel-token';
import { CHANNEL_PROBES, extractBotIdentity } from './lib/channel-probe';
import { siblingPluginDirs, versionedCacheCoreDir, readHermitMeta, readCoreName } from './lib/plugin-siblings';
import { CUSTOM_CHECK_PREFIX, runCustomChecks } from './lib/doctor-custom-checks';
import { doctorAlertsPath, readAlertState, mutateOwnedAlerts, DOCTOR_PREFIX } from './lib/alert-state';
import { readDenials } from './lib/denial-log';
import { readRoutineHistory } from './lib/routines/history';
import { configuredScripts, pinKey, pinState, readPins, watchEntries } from './lib/script-pins';
import { watchHold } from './lib/script-review';
import { watchKey } from './lib/watch-text';
import { readMarketplace } from './lib/mod-bundle';
import { keysBeforeCore } from './mod-install';
import { promptTokensOf, compactibleTokens, isOwnTurn } from './lib/context-signal';
import { readContextSurface } from './lib/context-surface';
import { configuredAccounts, sessionsLinked } from './lib/accounts';
import { expandSessionName } from './lib/tmux';
import { reflectSuppressions } from './lib/proposals/metrics';
import { auditMessages, isEnglish, readMessagesFile } from './lib/messages';
import { readJson, writeStdout } from './lib/cli';
import { cmpSemver } from './lib/semver';
import { modLoadedForResident, pendingPurpose } from './lib/harness-mod';
import { repoState, secondMostRecentMatch, SHARED_FOLDER_NOTICE } from './lib/backup';
import { credproxyDir, proxyAnswers, readProxyInfo } from './lib/credproxy-env';
import { findResident, residentInOtherPidNamespace } from './lib/session-registry';
import { bootMismatch } from './lib/monitor-health';
import { routineHealth } from './lib/routines/arm';
import { hasController } from './lib/browser-link';
import { shortenedLines } from './lib/docker-env';
import { browserHostDrift } from './browser-host';
import { handbackWatched, linkHost, linkReach, linkRoute } from './lib/browser-link';
import { heartbeatHealth } from './lib/heartbeat/monitor-cmd';
import { effectiveHeartbeatMode } from './lib/heartbeat/control';
import { readBootId } from './lib/routines/registry';
import { projectRootOf, resolveGate } from './lib/routines/gate';
import { probeDeclaredCredentials, strayTokenNote, chromeAuthNote } from './lib/credential-probe';
import { CONTAINER_SOCKET, isEnabled as connectorEnabled, socketPath as connectorSocketPath, socketStatus, storeDir as connectorStore } from './lib/connector';

type Json = any;

// Each check consumes the `lib/` verdict where one exists and adds phrasing only,
// as checkHeartbeat and checkRoutineMonitor do with heartbeatHealth and routineHealth.
// Every check takes its paths as an argument defaulting to PATHS (the argv-derived
// set the CLI runs on), so a test can drive one check against its own scratch dir
// without reloading this module — the seam escalate()/markNotified() already had.
export interface DoctorPaths {
  hermitDir: string;
  configPath: string;
  stateDir: string;
  proposalsDir: string;
  reportPath: string;
  pluginRoot: string;
  hooksPath: string;
  costLog: string;
}

function resolvePaths(dir: string, root: string): DoctorPaths {
  const hermitDir = path.resolve(dir);
  const stateDir = path.join(hermitDir, 'state');
  return {
    hermitDir,
    configPath: path.join(hermitDir, 'config.json'),
    stateDir,
    proposalsDir: path.join(hermitDir, 'proposals'),
    reportPath: path.join(stateDir, 'doctor-report.json'),
    pluginRoot: root,
    hooksPath: path.join(root, 'hooks', 'hooks.json'),
    // Resolve the cost log relative to the hermit dir (from argv), not the CWD —
    // doctor is often run from a different directory than the project root.
    costLog: costLogPath(hermitDir),
  };
}

const PATHS = resolvePaths(
  resolveProjection(path.resolve(process.argv[2] || '.hermit')),
  process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dir, '..'),
);

// State files expected to exist after a healthy hatch.
const EXPECTED_STATE_FILES = [
  'alert-state.json',
  'reflection-state.json',
  'runtime.json',
  'monitors.runtime.json',
  'template-manifest.json',
];

// ----------------- Checks -----------------

function checkRuntime(p: DoctorPaths = PATHS) {
  const { pluginRoot } = p;
  try {
    const required: string | null = readHermitMeta(pluginRoot).required_bun_version || null;
    const bun = pathBun();
    if (!bun) return { id: 'runtime', status: 'fail', detail: 'bun not found. Install: curl -fsSL https://bun.sh/install | bash' };
    const { version, realPath } = bun;
    const problem = bunProblem(required, version, realPath);
    if (problem) return { id: 'runtime', status: 'fail', detail: isContainer()
      ? `Bun ${version} is below hermitd's minimum ${problem.minimum}. Run \`hermitd update\` on the host.`
      : problem.text };
    return { id: 'runtime', status: 'ok', detail: `bun ${version}${required ? ` (required ${required})` : ''}` };
  } catch (e: any) {
    return { id: 'runtime', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

function checkConfig(p: DoctorPaths = PATHS) {
  const { configPath } = p;
  try {
    if (!fs.existsSync(configPath)) {
      return { id: 'config', status: 'fail', detail: 'config.json not found. Run /hermitd:hatch' };
    }
    const config = parseConfigJson(fs.readFileSync(configPath, 'utf8'));
    const { errors, warnings } = validate(config);
    if (errors.length > 0) {
      // No command writes the mark that turns the access settings on, and the error says what to do instead.
      const fix = errors[0] === accessMarkError(config) ? '' : '. Fix it with /hermitd:hermit-settings';
      return { id: 'config', status: 'fail', detail: `${errors.length} error(s): ${errors[0]}${fix}` };
    }
    if (warnings.length > 0) {
      // That command cannot turn the access settings on, and the warning says what does.
      const fix = warnings[0] === inactiveAccessWarning(config) ? '' : '. Fix it with /hermitd:hermit-settings';
      return { id: 'config', status: 'warn', detail: `${warnings.length} warning(s): ${warnings[0]}${fix}` };
    }
    return { id: 'config', status: 'ok', detail: 'all required keys present' };
  } catch (e: any) {
    return { id: 'config', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

// A helper account shares the agent's session registry through a link in its
// config folder; without it the agent cannot message or hear from its helpers.
function checkAccounts(p: DoctorPaths = PATHS) {
  const id = 'accounts';
  try {
    const accounts = configuredAccounts(p.hermitDir);
    const names = Object.keys(accounts);
    if (!names.length) return { id, status: 'ok', detail: 'none configured' };
    const unlinked = names.filter(name => !sessionsLinked(String(accounts[name]?.config_dir)));
    if (unlinked.length) return { id, status: 'warn', detail: `session registry not linked for ${unlinked.join(', ')}; the next helper launched on that account relinks it` };
    return { id, status: 'ok', detail: `${names.length} linked` };
  } catch (e: any) {
    return { id, status: 'warn', detail: `check failed: ${e.message}` };
  }
}

function checkHooks(p: DoctorPaths = PATHS) {
  const { pluginRoot, hooksPath } = p;
  try {
    if (!fs.existsSync(hooksPath)) {
      return { id: 'hooks', status: 'fail', detail: `hooks.json not found at ${hooksPath}. Run hermitd update on the host` };
    }
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    const missing: string[] = [];
    const groups = hooks.hooks || {};
    const PLUGIN_SCRIPT_RE = /\$\{CLAUDE_PLUGIN_ROOT\}\/(\S+?\.(?:ts|js|sh|py))/;
    const checkRef = (s: string) => {
      const m = s.match(PLUGIN_SCRIPT_RE);
      if (m && !fs.existsSync(path.join(pluginRoot, m[1]))) missing.push(m[1]);
    };
    for (const entries of Object.values(groups) as Json[]) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        for (const h of entry.hooks || []) {
          // String-form hooks carry the path in `command`; exec-form hooks
          // (command: "bun", args: [path]) carry it in `args` — both count.
          checkRef(h.command || '');
          for (const arg of Array.isArray(h.args) ? h.args : []) {
            if (typeof arg === 'string') checkRef(arg);
          }
        }
      }
    }
    if (missing.length > 0) {
      return { id: 'hooks', status: 'fail', detail: `missing script(s): ${missing.join(', ')}. Run hermitd update on the host` };
    }
    return { id: 'hooks', status: 'ok', detail: 'all referenced hook scripts exist' };
  } catch (e: any) {
    return { id: 'hooks', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

// `repair` is false for the routine gate and the post-upgrade verdict: a repair there
// clears the finding before the skill run that announces it, so the notice would be lost.
function checkStateFiles(p: DoctorPaths = PATHS, repair = true) {
  const { hermitDir, stateDir } = p;
  try {
    if (!fs.existsSync(stateDir)) {
      return { id: 'state', status: 'warn', detail: 'state/ directory does not exist. Run hermitd start on the host to create it' };
    }
    const stateFiles = globDir(stateDir, /\.jsonl?$/);
    const broken: string[] = [];
    const residue: { name: string; cite: string }[] = [];
    // `name:3,7,9 (+2 more)`; bounded so a badly torn ledger stays digest-sized.
    const cite = (name: string, nums: number[]) =>
      `${name}:${nums.slice(0, 3).join(',')}${nums.length > 3 ? ` (+${nums.length - 3} more)` : ''}`;
    const parses = (s: string) => { try { JSON.parse(s); return true; } catch { return false; } };
    for (const f of stateFiles) {
      const name = path.basename(f);
      try {
        const raw = fs.readFileSync(f, 'utf8');
        // A JSONL ledger has no whole-file JSON shape, and a torn trailing line is
        // expected rather than corruption (report-export.ts, prune-observations.ts
        // and config-audit.ts all keep unparseable lines verbatim). Only an
        // *unterminated* final line is a partial write, though: when the file ends
        // in a newline every line is complete and must be validated, or a
        // single-line corrupt ledger reports as parsing cleanly.
        if (f.endsWith('.jsonl')) {
          const lines = raw.split('\n');
          const complete = raw.endsWith('\n') ? lines : lines.slice(0, -1);
          const bad: number[] = [];
          const nul: number[] = [];
          complete.forEach((line, i) => {
            if (!line.trim() || parses(line)) return;
            // A crash mid-append can leave NUL bytes ahead of an intact row (the
            // filesystem zero-fills the extended size). The row itself is fine, so
            // that is a mechanical repair, not corruption.
            const stripped = line.replace(/^\0+/, '');
            const intact = stripped !== line && (!stripped.trim() || parses(stripped));
            (intact ? nul : bad).push(i + 1);
          });
          if (bad.length > 0) broken.push(cite(name, bad));
          if (nul.length > 0) residue.push({ name, cite: cite(name, nul) });
        } else {
          JSON.parse(raw);
        }
      } catch (e) { broken.push(name); }
    }
    if (broken.length > 0) {
      return { id: 'state', status: 'fail', detail: `unparseable: ${broken.join(', ')}. Fix the named file or move it aside` };
    }
    if (residue.length > 0 && !repair) {
      return {
        id: 'state',
        tier: 'maintainer' as const,
        status: 'warn',
        detail: `crash leftovers (NUL bytes) at ${residue.map(r => r.cite).join(', ')}; the next doctor run repairs them`,
      };
    }
    if (residue.length > 0) {
      // Valid JSON text never contains a raw NUL, so deleting every one is a lossless
      // repair; the original stays beside it as `<name>.bak`. Like append-jsonl's
      // prune, the rewrite is unlocked: an append landing between the read and the
      // rename is lost, bounded here by this only following a crash.
      const failed: string[] = [];
      for (const { name } of residue) {
        const file = path.join(stateDir, name);
        try {
          const mode = fs.statSync(file).mode & 0o777;
          fs.copyFileSync(file, `${file}.bak`);
          fs.chmodSync(`${file}.bak`, mode);
          // Bytes, not text: a torn multi-byte character in the unterminated last line must survive as is.
          writeFileAtomic(file, fs.readFileSync(file).filter(b => b !== 0), mode);
        } catch (e: any) {
          failed.push(`${name} (${e?.code ?? e?.message ?? 'error'})`);
        }
      }
      // Maintainer tier: a mechanical repair is diagnostics, not something to put in a client chat.
      return {
        id: 'state',
        tier: 'maintainer' as const,
        status: 'warn',
        detail: failed.length > 0
          ? `crash leftovers (NUL bytes) at ${residue.map(r => r.cite).join(', ')}; repair failed: ${failed.join(', ')}. Fix the named file or move it aside`
          : `repaired crash leftovers (NUL bytes) at ${residue.map(r => r.cite).join(', ')}; originals kept as ${residue.map(r => `${r.name}.bak`).join(', ')}`,
      };
    }
    const missing = EXPECTED_STATE_FILES.filter(
      f => !fs.existsSync(path.join(stateDir, f))
    );
    if (missing.length > 0) {
      return {
        id: 'state',
        status: 'warn',
        detail: `missing (recreated on next session): ${missing.join(', ')}`,
      };
    }
    const manifestPath = path.join(stateDir, 'template-manifest.json');
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!m || typeof m.files !== 'object' || Array.isArray(m.files)) {
        return { id: 'state', status: 'fail', detail: 'template-manifest.json: missing or invalid `files` object. Run hermitd update on the host' };
      }
      const badKeys = Object.entries(m.files).filter(
        ([, v]: [string, any]) => typeof v?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(v.sha256)
      ).map(([k]) => k);
      if (badKeys.length > 0) {
        return { id: 'state', status: 'fail', detail: `template-manifest.json: invalid sha256 in: ${badKeys.join(', ')}. Run hermitd update on the host` };
      }
    } catch {
      // file existence was already checked above; any error here is unexpected
      return { id: 'state', status: 'fail', detail: 'template-manifest.json: unreadable. Run hermitd update on the host' };
    }
    return { id: 'state', status: 'ok', detail: `${stateFiles.length} state file(s) parse cleanly` };
  } catch (e: any) {
    return { id: 'state', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

function checkCost(p: DoctorPaths = PATHS) {
  const { hermitDir, costLog } = p;
  try {
    if (!fs.existsSync(costLog)) {
      return { id: 'cost', status: 'warn', detail: 'no cost data yet (.claude/cost-log.jsonl absent). Nothing to do. Data appears after the first turn' };
    }

    const today = new Date().toISOString().slice(0, 10);
    let todayTotal = 0;
    let todayTokens = 0;
    let todayCacheRead = 0;
    const lines = fs.readFileSync(costLog, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.timestamp && entry.timestamp.startsWith(today)) {
          todayTotal += entry.estimated_cost_usd || 0;
          todayTokens += entry.total_tokens || 0;
          todayCacheRead += entry.cache_read_tokens || 0;
        }
      } catch {}
    }
    const detail = `today $${todayTotal.toFixed(4)} · ${kStr(todayTokens)} tokens, ${kStr(todayCacheRead)} cached`;

    try {
      const idx = readCostIndex(costIndexPath(hermitDir));
      if (idx && idx.skipped_corrupt_lines > 0) {
        const corruptCount = idx.skipped_corrupt_lines;
        const corruptDetail = `${corruptCount} corrupt cost-log ${corruptCount === 1 ? 'line' : 'lines'} skipped; recorded spend may be understated. Remove unreadable lines from .claude/cost-log.jsonl`;
        return {
          id: 'cost',
          status: 'warn',
          detail: `${detail}; ${corruptDetail}`,
          alert_detail: corruptDetail,
        };
      }
    } catch {
      // Non-fatal — cost-index absent on fresh install
    }

    return { id: 'cost', status: 'ok', detail };
  } catch (e: any) {
    return { id: 'cost', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

function checkProposals(p: DoctorPaths = PATHS) {
  try {
    const inventory = readTaskInventory(p.hermitDir);
    if (!inventory.ok) return { id: 'proposals', status: 'fail', detail: 'Task decisions unreadable. Run .hermit/bin/hermitd-run task list .hermit --all --json to see the error' };
    const waiting = inventory.records.filter(record => record.status === 'open' && record.waiting_on && record.decision);
    return { id: 'proposals', status: 'ok', detail: `${waiting.length} pending decision(s)` };
  } catch (error: any) { return { id: 'proposals', status: 'fail', detail: error.message + '. Run .hermit/bin/hermitd-run task list .hermit --all --json to see the error' }; }
}

// Full npm-style range evaluation (`>=`, `~`, `^`, `||`, comparators) via Bun.semver.
// Unparseable ranges are treated as satisfied — same fail-open posture as the old
// hand-rolled check: don't second-guess a range we can't read.
function satisfiesRange(version: any, range: any): boolean {
  if (typeof version !== 'string' || typeof range !== 'string') return true;
  return Bun.semver.satisfies(version, range);
}

function checkDependencies(p: DoctorPaths = PATHS) {
  const { pluginRoot } = p;
  try {
    // Read core version + name from this plugin's own manifest.
    const corePj = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
    if (!fs.existsSync(corePj)) {
      return { id: 'dependencies', status: 'ok', detail: 'core manifest absent — skipping range check' };
    }
    let coreManifest: Json;
    try {
      coreManifest = JSON.parse(fs.readFileSync(corePj, 'utf8'));
    } catch {
      return { id: 'dependencies', status: 'warn', detail: 'core plugin.json unreadable. Run hermitd update on the host' };
    }
    const coreVersion: string = coreManifest.version;
    if (!coreVersion) {
      return { id: 'dependencies', status: 'ok', detail: 'core version not set — skipping range check' };
    }

    const mismatches: string[] = [];
    let checked = 0;
    for (const dir of siblingPluginDirs(pluginRoot, coreManifest.name || '')) {
      const pj = path.join(dir, '.claude-plugin', 'plugin.json');
      let manifest: Json;
      try { manifest = JSON.parse(fs.readFileSync(pj, 'utf8')); } catch { continue; }
      const meta = readHermitMeta(dir);
      const range = meta.required_core_version;
      if (!range) continue;
      checked++;
      if (!satisfiesRange(coreVersion, range)) {
        mismatches.push(`${manifest.name || path.basename(dir)} requires ${range} (core is ${coreVersion})`);
      }
    }

    if (mismatches.length > 0) {
      return {
        id: 'dependencies',
        status: 'warn',
        detail: `${mismatches.length} sibling(s) outside required_core_version range: ${mismatches[0]}${mismatches.length > 1 ? '…' : ''}. Run hermitd update on the host`,
      };
    }
    if (checked === 0) {
      return { id: 'dependencies', status: 'ok', detail: 'no sibling plugins declare required_core_version' };
    }
    return { id: 'dependencies', status: 'ok', detail: `${checked} sibling plugin(s) within required_core_version range` };
  } catch (e: any) {
    return { id: 'dependencies', status: 'warn', detail: `check failed: ${e.message}` };
  }
}

// ----------------- Version currency -----------------
const UPDATE_STEP = 'type `/hermitd:hermit-update` in a terminal or the Claude app (Docker: `hermitd update` on the host)';
/** The restart that loads the installed core; a Docker restart also needs a current image. */
const restartStep = () => isContainer()
  ? 'run `hermitd update` on the host, which rebuilds and restarts the agent; hermit-evolve runs at its start'
  : 'run `hermitd restart`; hermit-evolve runs at the agent\'s start';
// The update waits five minutes on a reload, so an in-flight upgrade older than this is past any live claim.
const UPGRADE_STALL_MS = 10 * 60 * 1000;

/** An upgrade an older core copy claimed and no newer copy took over: the reload left no core to finish it. */
function upgradeStalled(entry: { claimed_at?: string; claimer_version?: string; expect_version?: string }, now = Date.now()): boolean {
  const claimed = Date.parse(entry.claimed_at ?? '');
  return Number.isFinite(claimed) && now - claimed > UPGRADE_STALL_MS
    && !!entry.expect_version && !!entry.claimer_version && entry.claimer_version !== entry.expect_version;
}
// The version-gap signal hermit-evolve's evolve-plan.ts computes (recorded-vs-installed)
// is reactive — it only reports once the operator runs /hermit-evolve. This check is the
// proactive half: "is a newer version already sitting in the local marketplace cache that
// /plugin update hasn't pulled in yet." That cache is only as fresh as the last explicit
// `claude plugin marketplace update` (confirmed empirically — no automatic background
// refresh exists in the CC CLI or anywhere in this plugin's own scripts), so a stale cache
// under-reports rather than over-reports: this check can miss a newer release, but it can
// never claim currency the install doesn't actually have. Worded accordingly below.

/** Locate the marketplace-cache marketplace.json this install's `claude plugin marketplace
 *  update` would refresh, given the versioned-cache layout siblingPluginDirs already
 *  detects (pluginRoot = .claude/plugins/cache/<mp>/<coreName>/<version>/). Returns null
 *  in the monorepo/flat-layout branch (dev checkout — nothing to compare against) or when
 *  the tree/file isn't present. HERMIT_DOCTOR_MARKETPLACE_FILE overrides for tests, since
 *  the real path depends on machine-local install layout the test harness doesn't control. */
function marketplaceCacheFile(coreName: string, p: DoctorPaths): string | null {
  const { pluginRoot } = p;
  const override = process.env.HERMIT_DOCTOR_MARKETPLACE_FILE;
  if (override) return fs.existsSync(override) ? override : null;
  const coreDir = versionedCacheCoreDir(pluginRoot, coreName);
  if (!coreDir) return null; // flat/monorepo layout — no cache to compare
  const cacheMarketplaceDir = path.resolve(coreDir, '..'); // .../plugins/cache/<mp>
  const mp = path.basename(cacheMarketplaceDir);
  const pluginsRoot = path.resolve(cacheMarketplaceDir, '..', '..'); // .../plugins/cache/<mp> -> .../plugins
  const file = path.join(pluginsRoot, 'marketplaces', mp, '.claude-plugin', 'marketplace.json');
  return fs.existsSync(file) ? file : null;
}

/** CHANGELOG.md for the newer version inside the marketplace-cache clone — the git checkout
 *  `claude plugin marketplace update` refreshes alongside marketplace.json, so it carries the
 *  newer version's entries even before `/plugin update` pulls the version's own install-cache
 *  dir. Resolved from the marketplace-repo root (mpFile is <mp-root>/.claude-plugin/marketplace.json)
 *  joined with the plugin's `source` (e.g. "./plugins/hermitd"). Returns null when
 *  the entry has no usable source or the file isn't present. This is the source that actually
 *  carries the (installedVersion, cachedVersion] range when the check fires; the install-cache
 *  and installed-snapshot CHANGELOGs both stop at installedVersion in that state. */
function marketplaceRepoChangelogPath(mpFile: string, entry: Json): string | null {
  const source = typeof entry?.source === 'string' ? entry.source : '';
  if (!source) return null;
  const repoRoot = path.dirname(path.dirname(mpFile)); // <mp-root>/.claude-plugin/marketplace.json -> <mp-root>
  const file = path.join(repoRoot, source, 'CHANGELOG.md');
  return fs.existsSync(file) ? file : null;
}

/** CHANGELOG.md for a cached-but-not-yet-installed version in the versioned install cache
 *  (.claude/plugins/cache/<mp>/<coreName>/<version>/), used only when `/plugin update` has
 *  already pulled the version's files but hermit-evolve hasn't run yet. */
function cachedVersionChangelogPath(coreName: string, version: string, p: DoctorPaths): string | null {
  const { pluginRoot } = p;
  const coreDir = versionedCacheCoreDir(pluginRoot, coreName);
  if (!coreDir) return null;
  const file = path.join(coreDir, version, 'CHANGELOG.md');
  return fs.existsSync(file) ? file : null;
}

/** True if any CHANGELOG.md section for a version in (from, to] carries a `### Fixed`
 *  heading — escalates version-currency's wording so "behind" doesn't read as purely
 *  cosmetic when the gap includes an actual bug fix. */
function changelogRangeHasFixed(from: string, to: string, file: string): boolean {
  try {
    const changelog = fs.readFileSync(file, 'utf8');
    const sections = changelog.split(/^## \[/m).slice(1);
    for (const section of sections) {
      const m = section.match(/^([^\]]+)\]/);
      const version = m?.[1];
      if (!version || !/^\d+\.\d+\.\d+/.test(version)) continue;
      if (Bun.semver.order(version, from) > 0 && Bun.semver.order(version, to) <= 0 && /^### Fixed/m.test(section)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function checkVersionCurrency(p: DoctorPaths = PATHS) {
  const { pluginRoot } = p;
  try {
    const corePj = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
    if (!fs.existsSync(corePj)) {
      return { id: 'version-currency', status: 'ok', detail: 'core manifest absent — skipping' };
    }
    let coreManifest: Json;
    try {
      coreManifest = JSON.parse(fs.readFileSync(corePj, 'utf8'));
    } catch {
      return { id: 'version-currency', status: 'warn', detail: 'core plugin.json unreadable' };
    }
    const installedVersion: string = coreManifest.version;
    const coreName: string = coreManifest.name || '';
    if (!installedVersion || !coreName) {
      return { id: 'version-currency', status: 'ok', detail: 'core name/version not set — skipping' };
    }

    const stamp = readSettledConfig(p.hermitDir)._hermit_versions?.hermitd ?? '0.0.0';
    const relation = cmpSemver(installedVersion, stamp);
    const markerState = updateMarkerState(p.stateDir);
    const versions = `installed ${installedVersion}, applied stamp ${stamp}; update marker ${markerState}`;
    const row = { id: 'version-currency', installed_version: installedVersion };
    const attempt = currentUpgrade(p.hermitDir);
    if (attempt && upgradeAttemptStalled(p.hermitDir, attempt)) {
      return {
        ...row, status: 'warn',
        detail: `${versions}. Upgrade ${attempt.attempt_id} is stalled. Type \`/hermitd:hermit-evolve unattended ${attempt.attempt_id}\` to resume.`,
      };
    }
    if (relation > 0) {
      const pending = pendingPurpose(p.hermitDir, 'upgrade');
      if (pending && upgradeStalled(pending)) {
        return { ...row, status: 'warn', detail: `${versions} — upgrade claimed at ${pending.claimed_at} by core ${pending.claimer_version} never finished: the newer core did not load after the reload; ${restartStep()}` };
      }
      return { ...row, status: 'warn', detail: `${versions} — upgrade ${pending ? `queued at ${pending.requested_at}` : 'pending; type `/hermitd:hermit-evolve` in a terminal or the Claude app'}`,
        ...(!pending ? { fix: 'evolve' } : {}) };
    }
    if (relation < 0) return { ...row, status: 'warn', detail: `${versions} — ${UPDATE_STEP}` };
    if (markerState === 'stale') return { ...row, status: 'warn', detail: `${versions} — ${UPDATE_STEP} again` };
    if (markerState === 'fresh') return { ...row, status: 'ok', detail: versions };

    const mpFile = marketplaceCacheFile(coreName, p);
    if (!mpFile) {
      return { ...row, status: 'ok', detail: 'no marketplace cache to compare against (dev checkout, or marketplace never added)' };
    }
    let marketplace: Json;
    try {
      marketplace = JSON.parse(fs.readFileSync(mpFile, 'utf8'));
    } catch {
      return { ...row, status: 'ok', detail: 'marketplace cache unreadable — skipping' };
    }
    const entry = (Array.isArray(marketplace.plugins) ? marketplace.plugins : []).find((plugin: Json) => plugin.name === coreName);
    const cachedVersion: string = entry?.version;
    if (!cachedVersion || !/^\d+\.\d+\.\d+/.test(cachedVersion) || !/^\d+\.\d+\.\d+/.test(installedVersion)) {
      return { ...row, status: 'ok', detail: 'marketplace cache has no comparable version entry — skipping' };
    }

    let cachedAt = '';
    try { cachedAt = ` (cached ${fs.statSync(mpFile).mtime.toISOString().slice(0, 10)})`; } catch {}

    if (Bun.semver.order(cachedVersion, installedVersion) <= 0) {
      return { ...row, status: 'ok', detail: `installed ${installedVersion}, no newer version in local marketplace cache${cachedAt}` };
    }

    // Read the newer version's CHANGELOG from the marketplace-cache clone (refreshed with
    // marketplace.json), falling back to the install cache if `/plugin update` already pulled
    // it. pluginRoot's own CHANGELOG.md is deliberately NOT a fallback: as the installed
    // version's frozen snapshot it stops at installedVersion, so scanning it for the
    // (installedVersion, cachedVersion] range is structurally empty and would silently
    // under-report a bug-fix gap. HERMIT_DOCTOR_CHANGELOG_PATH is the test seam. When no
    // source is resolvable the escalation is simply omitted rather than faked.
    const cachedChangelog =
      marketplaceRepoChangelogPath(mpFile, entry)
      || cachedVersionChangelogPath(coreName, cachedVersion, p)
      || process.env.HERMIT_DOCTOR_CHANGELOG_PATH
      || null;
    const escalation = cachedChangelog && changelogRangeHasFixed(installedVersion, cachedVersion, cachedChangelog) ? ' — includes Fixed entries' : '';
    return {
      ...row,
      status: 'warn',
      detail: `installed ${installedVersion}, marketplace cache has ${cachedVersion}${cachedAt}${escalation} — ${UPDATE_STEP}`,
    };
  } catch (e: any) {
    return { id: 'version-currency', status: 'warn', detail: `check failed: ${e.message}` };
  }
}

// Pure helpers — no subprocess, fully testable in isolation.

/** Returns true if two IPv4 CIDR strings overlap. Fails open (returns false) on any parse error. */
function cidrOverlap(a: string, b: string): boolean {
  try {
    const parse = (s: string) => {
      const [ip, prefix] = s.split('/');
      const bits = parseInt(prefix, 10);
      const parts = ip.split('.').map(Number);
      const n = (parts[0] << 24 | parts[1] << 16 | parts[2] << 8 | parts[3]) >>> 0;
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return { base: n & mask, mask };
    };
    const na = parse(a), nb = parse(b);
    return (na.base & nb.mask) === nb.base || (nb.base & na.mask) === na.base;
  } catch { return false; }
}

/** True when an allowlist `server=/.../` line names the host or one of its parent domains. */
function allowlistCovers(allow: string, host: string): boolean {
  const named = new Set(allow.split('\n').filter(line => line.startsWith('server=/')).flatMap(line => line.split('/').slice(1, -1)));
  const labels = host.split('.');
  return labels.some((_, i) => i < labels.length - 1 && named.has(labels.slice(i).join('.')));
}

function checkDockerSecurity(p: DoctorPaths = PATHS, proxyMount = credproxyDir()) {
  const { hermitDir } = p;
  // Reads docker.security.* in config.json and the host's approval record. When a
  // posture is declared, the host also shells out to
  // `docker compose config --format json` (timeout 10s) to detect:
  //   - hermit service ports conflicting with network_mode:service:hermit-netguard (fail)
  //   - overlay subnet colliding with another Docker network on this host (warn)
  // All subprocess failures degrade to warn, never fail — daemon-down is transient.
  try {
    // Anchor to the project root (parent of the agent dir), not process.cwd().
    const projectRoot = path.join(hermitDir, '..');

    const config: Json = readSettledConfig(hermitDir);
    const sec = (config.docker && config.docker.security) || null;
    // managed_ceiling governs the image's deny floor, not the overlay.
    const declared = sec && Object.entries(sec).some(([k, v]: [string, Json]) => k !== 'managed_ceiling' &&
      (v && typeof v === 'object' ? (v.enabled === true || v.plugin_installs === true) : v === true)
    );

    if (!declared) {
      return { id: 'docker-security', status: 'ok', detail: 'not configured (type /docker-security in a terminal or the Claude app to enable)' };
    }

    const net = sec.network;
    const dnsMode = net?.enabled ? (net.dns_mode === 'enforce' ? 'enforce' : 'log-only') : null;
    const posture = `posture declared${dnsMode ? ` (DNS ${dnsMode})` : ''}`;
    // The host renders the rules from config inside its approved copy and records what it
    // approved and started; the project's own rule files are not what runs.
    const note = readApprovalNote(projectRoot);
    let drift: string | null = null;
    if (note?.status === 'approved') {
      if (net?.enabled && note.security === 'disabled') {
        // The record predates turning LAN containment on: no lifecycle command has applied it yet.
        drift = 'LAN containment is on in config but not applied yet; run `hermitd restart` on the host';
      } else if (net?.enabled && note.security !== 'rendered') {
        drift = `the host did not render the netguard rules (${note.security}); run \`hermitd setup docker-security\` on the host`;
      }
    }
    // The credential proxy's host list and address come from its read-only mount (container only).
    const proxy = sec.credential_proxy?.enabled === true ? readProxyInfo(proxyMount) : null;
    if (!drift && dnsMode === 'enforce' && proxy) {
      const allow = expectedAllowlist(projectRoot, config);
      const uncovered = proxy.hosts.map((h) => h.host).filter((h) => !allowlistCovers(allow, h));
      if (uncovered.length) {
        drift = `DNS allowlist lacks credential proxy hosts ${uncovered.join(', ')}, so those requests are refused; add them to the allowlist with /docker-security from a terminal or the Claude app`;
      }
    }
    const proxyDown = proxy && !proxyAnswers(proxy.address)
      ? `the credential proxy does not answer at ${proxy.address}, so mapped hosts get no credentials; run \`hermitd restart\` on the host`
      : null;
    const settled = (detail: string) => drift
      ? { id: 'docker-security', status: 'warn', detail: drift }
      : proxyDown ? { id: 'docker-security', status: 'warn', detail: proxyDown }
      : { id: 'docker-security', status: 'ok', detail };

    // Posture declared. The deep checks below need the docker CLI,
    // which does not exist inside the hermit container — verification is a host-side
    // concern. Gating here (rather than degrading the ENOENT to warn) keeps a
    // dockerized hermit from reporting a permanent, unfixable warn. Gate on live
    // container detection only: `runtime_mode` records how the hermit was *booted*
    // and stays 'docker' in the bind-mounted state dir the host reads, so keying off
    // it would silently disable the host-side checks for every dockerized hermit.
    if (isContainer()) {
      return settled(`${posture} (in-container: compose verification runs on the host)`);
    }

    // Posture declared: run deeper checks via subprocess.
    const baseCompose = path.join(projectRoot, 'docker-compose.hermit.yml');
    if (!fs.existsSync(baseCompose)) {
      return settled(posture);
    }

    let composeCfg: Json;
    try {
      composeCfg = JSON.parse(execFileSync('docker', [
        'compose', ...composeFiles(projectRoot),
        'config', '--format', 'json',
      ], { cwd: projectRoot, timeout: 10_000 }).toString());
    } catch (e: any) {
      return {
        id: 'docker-security',
        status: 'warn',
        detail: `posture declared (could not verify via docker compose: ${e.message.slice(0, 80)})`,
      };
    }

    // Check 1: hermit service has ports AND network_mode is service:hermit-netguard.
    const hermitSvc = (composeCfg.services || {}).hermit || {};
    const hermitPorts = hermitSvc.ports || [];
    const networkMode = hermitSvc.network_mode || '';
    if (hermitPorts.length > 0 && networkMode.startsWith('service:')) {
      return {
        id: 'docker-security',
        status: 'fail',
        detail: 'hermit service has ports: but uses network_mode:service:hermit-netguard — Docker will reject this. Ask your operator to re-run /docker-security from a terminal or the Claude app → "Move ports to netguard", then delete the ports: block from docker-compose.hermit.yml.',
      };
    }

    // Check 2: overlay subnet collides with another Docker network on this host.
    const lanEnabled = sec && sec.network && sec.network.enabled;
    if (lanEnabled) {
      const overlaySubnet = sec.network && sec.network.subnet;
      if (overlaySubnet) {
        try {
          const netNames = execFileSync('docker', ['network', 'ls', '--format', '{{.Name}}'],
            { timeout: 10_000 }).toString().trim().split('\n').filter(Boolean);

          const projectName = (composeCfg.name || path.basename(projectRoot)).toLowerCase();

          for (const net of netNames) {
            let inspectOut = '';
            try {
              inspectOut = execFileSync('docker', ['network', 'inspect', net,
                '--format', '{{range .IPAM.Config}}{{.Subnet}}{{end}}|||{{json .Labels}}'],
                { timeout: 5_000 }).toString().trim();
            } catch { continue; }

            const [subnetPart, labelsPart] = inspectOut.split('|||');
            const subnet = (subnetPart || '').trim();
            if (!subnet || !subnet.includes('/')) continue;

            // Exclude this project's own hermit-net via labels.
            let labels: Json = {};
            try { labels = JSON.parse(labelsPart || '{}'); } catch {}
            const isOwnHermitNet =
              (labels['com.docker.compose.project'] || '').toLowerCase() === projectName &&
              labels['com.docker.compose.network'] === 'hermit-net';
            if (isOwnHermitNet) continue;

            if (cidrOverlap(overlaySubnet, subnet)) {
              return {
                id: 'docker-security',
                status: 'warn',
                detail: `overlay subnet ${overlaySubnet} overlaps Docker network "${net}" (${subnet}). Ask your operator to re-run /docker-security from a terminal or the Claude app to auto-pick a fresh subnet.`,
              };
            }
          }
        } catch (e: any) {
          return {
            id: 'docker-security',
            status: 'warn',
            detail: `posture declared (subnet collision check failed: ${e.message.slice(0, 80)})`,
          };
        }
      }
    }

    return settled(posture);
  } catch (e: any) {
    return { id: 'docker-security', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

/** A fresh marker is under an hour old; a future-dated or unparseable one is stale. */
function updateMarkerState(stateDir: string): 'fresh' | 'stale' | 'none' {
  const markerPath = path.join(stateDir, 'update-in-progress.json');
  if (!fs.existsSync(markerPath)) return 'none';
  const age = Date.now() - Date.parse(readJson(markerPath)?.at);
  return age >= 0 && age < 60 * 60 * 1000 ? 'fresh' : 'stale';
}

// A host lifecycle command that stopped with no terminal to ask, or an operator who answered N,
// leaves the change pending; this is the catch-up when no chat notice reached the operator.
// An approved set that has not started is reported for every agent, posture or not.
function checkDockerApproval(p: DoctorPaths = PATHS) {
  const id = 'docker-approval';
  switch (deploymentState(path.join(p.hermitDir, '..'))) {
    case 'approval_required':
      return { id, status: 'warn', detail: 'A Docker change is waiting for your approval. Run `hermitd approve` in a terminal on the host.' };
    case 'approved_not_deployed':
      // An update approves before it restarts, so its own window is not drift.
      return updateMarkerState(p.stateDir) === 'fresh'
        ? { id, status: 'ok', detail: 'update in progress' }
        : { id, status: 'warn', detail: 'Approved Docker changes have not started yet. ' + APPLY_APPROVED };
    default:
      return { id, status: 'ok', detail: 'no Docker change waiting for approval' };
  }
}

// Whether Compose dropped part of a `.env` value while reading its `$`. Names stay out of the
// row with the values: a name can say which service an agent uses.
function checkDockerEnv(p: DoctorPaths = PATHS, options: { container?: boolean; proc?: string } = {}) {
  const id = 'docker-env';
  if (!(options.container ?? isContainer())) return { id, status: 'ok', detail: 'not running in Docker' };
  let lines: number[];
  try {
    const file = path.join(p.hermitDir, '..', '.env');
    if (!fs.existsSync(file)) return { id, status: 'ok', detail: 'no `.env` file' };
    // PID 1 holds what Docker delivered. This process may have had values changed since. In a fleet
    // mesh or with `pid: host`, PID 1 is another container's or the host's, which has other mounts.
    const proc = options.proc ?? '/proc';
    if (fs.readlinkSync(`${proc}/1/ns/mnt`) !== fs.readlinkSync(`${proc}/self/ns/mnt`)) throw new Error('PID 1 is not this container');
    const delivered = fs.readFileSync(`${proc}/1/environ`, 'utf8').split('\0')
      .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]);
    lines = shortenedLines(fs.readFileSync(file, 'utf8'), Object.fromEntries(delivered));
  } catch {
    return { id, status: 'ok', detail: 'could not check the values in `.env`' };
  }
  if (!lines.length) return { id, status: 'ok', detail: 'no value in `.env` lost text to a `$`' };
  const where = lines.length === 1 ? `line ${lines[0]} of \`.env\` shows` : `lines ${lines.join(', ')} of \`.env\` show`;
  return { id, status: 'warn', detail: `The agent has a different value than ${where}, probably because Docker reads the \`$\` in it. If the \`$\` is part of the value, put the value in single quotes and run \`hermitd restart\` on the host. Otherwise define the variable it refers to.` };
}

// Whether the configured permission mode and rules can take effect. Read-only.
function checkPermissionRules(p: DoctorPaths = PATHS, options: { container?: boolean; managedSettingsPath?: string } = {}) {
  const id = 'permission-rules';
  try {
    const read = readConfigOrCovered(id, p);
    if ('covered' in read) return read.covered;
    const mode = read.config.permission_mode;
    const container = options.container ?? isContainer();
    // Startup's own condition (hermitd-start), read from the installed file only: it holds
    // while `managed_ceiling: false` is staged but not rebuilt.
    if (mode === 'bypassPermissions' && container
      && readJson(options.managedSettingsPath ?? MANAGED_SECURITY_SETTINGS)?.permissions?.disableBypassPermissionsMode === 'disable') {
      return { id, status: 'warn', detail: 'permission_mode is bypassPermissions but the image locks bypass mode, so the session runs in auto mode; run `hermitd restart --build` on the host to apply the configured mode' };
    }
    // A toolbox container or an unconverted Dockerfile has nothing a rebuild would add.
    if (container && managedFloorApplies(path.join(p.hermitDir, '..'), read.config)) {
      const file = options.managedSettingsPath ?? MANAGED_SECURITY_SETTINGS;
      if (!fs.existsSync(file)) return { id, status: 'warn', detail: 'deny floor missing; rebuild with hermitd update' };
      if (mode !== 'bypassPermissions' && readJson(file)?.permissions?.disableBypassPermissionsMode !== 'disable') {
        return { id, status: 'warn', detail: 'bypass lock missing; rebuild to apply' };
      }
    }

    if (mode === 'bypassPermissions' && !container && !bypassAccepted(p.hermitDir)) {
      return { id, status: 'warn', detail: 'permission_mode is bypassPermissions but nobody accepted it on this host, so the agent starts in auto mode; run `hermitd restart` in a terminal and accept it' };
    }

    // Claude Code drops every rule in a file it cannot parse, and no other check reports
    // these two. It accepts an empty file and a byte-order mark, which trim() also removes.
    const unparseable = ['settings.local.json', 'settings.json'].filter((name) => {
      const file = path.join(path.dirname(p.hermitDir), '.claude', name);
      if (!fs.existsSync(file)) return false;
      const text = fs.readFileSync(file, 'utf8').trim();
      try { if (text) JSON.parse(text); } catch { return true; }
      return false;
    });
    if (unparseable.length > 0) {
      return { id, status: 'warn', detail: `cannot judge permission rules: ${unparseable.join(', ')} unparseable` };
    }
    return { id, status: 'ok', detail: `permission_mode ${mode ? `"${mode}"` : 'unset'} enforces ask rules` };
  } catch (e: any) {
    // Not 'ok': nothing else checks these files for parseability, so a green row
    // here would hide the very posture gap this check exists to surface.
    return { id, status: 'warn', detail: `permission rules unreadable (${e?.message ?? 'error'})` };
  }
}

const MS_PER_DAY = 86400000;

function daysSince(iso: any): any {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return (Date.now() - t) / MS_PER_DAY;
}

// Informational only — never warns. A high empty rate is a legitimate steady state, and the
// counters are caller-blind (routine and manual /reflect both
// increment total_runs identically), so no warn could name a knob to turn.
function checkReflectLoop(p: DoctorPaths = PATHS) {
  const { stateDir, hermitDir } = p;
  try {
    const reflectPath = path.join(stateDir, 'reflection-state.json');
    if (!fs.existsSync(reflectPath)) {
      return { id: 'reflect', status: 'ok', detail: 'reflection-state.json absent (no reflect runs yet)' };
    }
    const rs = JSON.parse(fs.readFileSync(reflectPath, 'utf8'));
    const c = rs.counters || {};
    // Legacy and hand-edited state files carry strings, negatives, or missing keys. Mirrors
    // intOf() in update-reflection-state.ts, which rejects numeric strings too — so doctor never
    // reports a count the next reflect run is about to silently reset to 0.
    const int = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
    const total = int(c.total_runs);
    const since = typeof c.since === 'string' ? ` since ${c.since}` : '';
    if (total === 0) {
      return { id: 'reflect', status: 'ok', detail: `no reflect runs yet${since}` };
    }
    const empty = int(c.empty_runs);
    const props = int(c.proposals_created);
    // Suppressions come from the gate verdict rows, so every gate that ran is counted.
    const { total: suppress, by_code: suppressByCode } = reflectSuppressions(hermitDir);
    const rate = `${empty}/${total} empty (${Math.round((empty / total) * 100)}%)`;

    if (props + suppress === 0) {
      return { id: 'reflect', status: 'ok', detail: `${rate}, no output or suppressions${since}` };
    }
    // Most frequent code first; ties keep the order the codes first appeared in.
    const byCode = Object.entries(suppressByCode).sort((a, b) => b[1] - a[1]);
    const mix = byCode.length ? ` (${byCode.map(([code, n]) => `${code}:${n}`).join(', ')})` : '';
    const suppressed = suppress ? `, ${suppress} suppressed${mix}` : '';
    return {
      id: 'reflect',
      status: 'ok',
      detail: `${rate}, ${props} proposal(s)${suppressed}${since}`,
    };
  } catch (e: any) {
    return { id: 'reflect', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

function checkScheduler(p: DoctorPaths = PATHS) {
  const { stateDir } = p;
  // Reads state/cc-stop-snapshot.json written by stop-pipeline.ts on each Stop.
  // The snapshot is point-in-time at last Stop, not live — the captured_at
  // timestamp is always surfaced so staleness is visible rather than silently trusted.
  //
  // Missing snapshot → 'ok': not a failure. First run after upgrade always hits this.
  // unsupported_or_unreachable → 'warn': field was absent, meaning old CC or
  //   task registry unreachable. NEVER report this as "0 crons/tasks" — that
  //   conflation is the silent-wrongness cc-compat exists to prevent.
  try {
    const snapshotPath = path.join(stateDir, 'cc-stop-snapshot.json');
    if (!fs.existsSync(snapshotPath)) {
      return {
        id: 'scheduler',
        status: 'ok',
        detail: 'not yet captured (no Stop since upgrade)',
      };
    }

    const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    const ts = snap.captured_at || 'unknown time';
    // Format as a short ISO string (drop sub-seconds) for readability
    const tsShort = ts.replace(/\.\d+Z$/, 'Z');

    const crons = snap.session_crons || {};
    const tasks = snap.background_tasks || {};

    const isUnsupported = (f: Json) => !f.state || f.state === 'unsupported_or_unreachable';

    // Build per-field descriptions that never collapse absent → zero
    function describeField(field: Json, label: string) {
      if (isUnsupported(field)) {
        return `${label}: unsupported or unreachable`;
      }
      return `${label}: ${field.count} ${field.state === 'empty' ? '(empty)' : 'armed'}`;
    }

    const cronDesc = describeField(crons, 'crons');
    const taskDesc = describeField(tasks, 'tasks');

    const hasUnsupported = isUnsupported(crons) || isUnsupported(tasks);

    const ccVer = snap.cc_version ? ` (cc ${snap.cc_version})` : '';
    const detail = `${cronDesc}, ${taskDesc} — as of ${tsShort}${ccVer}`;

    if (hasUnsupported) {
      return { id: 'scheduler', status: 'warn', detail: detail + '. Update Claude Code, then restart the agent.' };
    }
    return { id: 'scheduler', status: 'ok', detail };
  } catch (e: any) {
    return { id: 'scheduler', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

// ----------------- Watchdog -----------------

/**
 * The unit name `hermitd-watchdog install` generated for this project.
 *
 * Expanded against the hermit dir, never lib/tmux's cwd-bound getSessionName:
 * doctor is routinely run from somewhere other than the project root, and a
 * wrong name here fails silently rather than loudly — systemd answers `show`
 * for a nonexistent unit with ExecMainStatus=0/Result=success, which reads as
 * a healthy watchdog.
 */
function watchdogUnitName(config: Json, hermitDir: string): string {
  // cmdInstall templates the session name into the instance unit.
  return `hermit-watchdog@${expandSessionName(config, path.dirname(hermitDir))}`;
}

function onHost(p: DoctorPaths, mode: unknown) {
  if (mode === 'docker' || isContainer()) return false;
  try { return !isDockerProject(path.dirname(p.hermitDir), p.pluginRoot); }
  catch { return false; } // An unreadable registry cannot establish host ownership.
}

function checkLinger(p: DoctorPaths = PATHS) {
  const ok = { id: 'linger', status: 'ok', detail: 'No logout risk detected' };
  if (process.platform !== 'linux' || !onHost(p, readRuntimeJson(p.stateDir)?.runtime_mode) || !Bun.which('systemctl')) return ok;
  try {
    const unit = watchdogUnitName(readConfigOrNull(p.hermitDir) ?? {}, p.hermitDir);
    if (!fs.existsSync(path.join(os.homedir(), '.config/systemd/user', unit + '.timer'))) return ok;
    const user = os.userInfo();
    const linger = execFileSync('loginctl', ['show-user', String(user.uid), '--property=Linger', '--value'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (linger.trim() === 'no') return {
      id: 'linger', status: 'warn',
      detail: 'The watchdog timer stops when you log out, and after a reboot it waits until you log in. ' +
        `Run \`loginctl enable-linger\` (if refused: \`sudo loginctl enable-linger ${user.username}\`).`,
    };
  } catch { /* No login manager or bus. */ }
  return ok;
}

function checkTmux(p: DoctorPaths = PATHS) {
  // A first start without tmux records interactive before installing a watchdog.
  const mode = readRuntimeJson(p.stateDir)?.runtime_mode;
  if ((mode === 'tmux' || mode === 'interactive') && onHost(p, mode) && !Bun.which('tmux')) {
    const install = process.platform === 'darwin' ? '`brew install tmux`' : '`sudo apt install tmux` or your package manager';
    return { id: 'tmux', status: 'warn', detail: 'tmux is not installed, so `hermitd start` runs the agent in your terminal ' +
      `and it stops when that terminal closes. Install it (${install}), close the running session, then run \`hermitd start\`.` };
  }
  return { id: 'tmux', status: 'ok', detail: 'No missing tmux detected' };
}


/**
 * Ask systemd how the unit's last run actually ended.
 *
 * A unit whose ExecStart cannot resolve its interpreter exits 127 before the
 * watchdog stamps last_run, so the staleness gate below does eventually notice —
 * but only after STALE_MS, and it reports the generic "enabled but not firing"
 * remedy for what is really a broken unit environment. Reading the unit's own
 * exit status names that case immediately and specifically.
 *
 * Best-effort by construction: not Linux, no systemctl, no bus, or no such unit
 * all mean "nothing to diagnose here", never a doctor failure.
 */
function checkWatchdogUnitStatus(serviceName: string): { status: 'fail'; detail: string; pathMissing: boolean } | null {
  if (process.platform !== 'linux' || !Bun.which('systemctl')) return null;
  try {
    const out = execFileSync(
      'systemctl',
      ['--user', 'show', `${serviceName}.service`, '-p', 'ExecMainStatus', '-p', 'Result'],
      // stdio pipes stdout only — systemctl's "Failed to connect to bus" would
      // otherwise leak into doctor output (same pattern as runExpiryProbe).
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const props: Record<string, string> = {};
    for (const line of out.split('\n')) {
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      props[line.slice(0, eq)] = line.slice(eq + 1).trim();
    }
    const execStatus = Number(props.ExecMainStatus);
    const result = props.Result;
    const failed = (Number.isFinite(execStatus) && execStatus !== 0) || (!!result && result !== 'success');
    if (!failed) return null;
    const remedy =
      execStatus === 127
        ? "the unit cannot resolve `bun` on its environment PATH — re-run `hermitd watchdog install` to bake the installing shell's PATH"
        : `inspect with \`journalctl --user -u ${serviceName}\``;
    return {
      status: 'fail',
      detail:
        `watchdog: systemd unit ${serviceName}.service last run failed ` +
        `(ExecMainStatus=${props.ExecMainStatus ?? '?'}, Result=${result ?? '?'}) — ${remedy}`,
      pathMissing: execStatus === 127,
    };
  } catch {
    return null;
  }
}

/**
 * A unit generated before the PATH fix carries no `Environment="PATH="` line.
 *
 * The exit-status probe above cannot see that case any more: hermitd-exec.sh now
 * resolves `bun` by absolute path, so such a unit exits 0 and stamps `last_run`,
 * and both the probe and the staleness gate read as healthy. The restart tier is
 * still broken — hermitd-start's preflight hard-fails when `bun` and `claude`
 * aren't on the unit's own PATH — so the unit file itself is the only remaining
 * evidence. Checked after liveness and the shutdown stamp: those are the
 * higher-severity signals and must win when several hold.
 */
function checkWatchdogUnitPathBaked(serviceName: string): { status: 'warn'; detail: string } | null {
  if (process.platform !== 'linux') return null;
  const unitFile = path.join(os.homedir(), '.config', 'systemd', 'user', `${serviceName}.service`);
  let unit: string;
  try { unit = fs.readFileSync(unitFile, 'utf-8'); } catch { return null; }
  if (/^Environment="?PATH=/m.test(unit)) return null;
  return {
    status: 'warn',
    detail:
      `watchdog: systemd unit ${serviceName}.service predates the PATH fix (no Environment=PATH) — ` +
      'the tick survives via the shim\'s bun fallback, but a restart dies in hermitd-start\'s ' +
      'preflight because `bun`/`claude` are off the unit PATH — re-run `hermitd watchdog install`',
  };
}

function checkWatchdog(p: DoctorPaths = PATHS) {
  const { hermitDir, stateDir } = p;
  try {
    const config = readSettledConfig(hermitDir);
    const wCfg = config.watchdog;

    let runtime: Json = null;
    try { runtime = JSON.parse(fs.readFileSync(path.join(stateDir, 'runtime.json'), 'utf-8')); } catch {}

    // scheduler_enabled is host-scheduler policy only: it gates hermitd-start's
    // `hermitd-watchdog install`. A Docker hermit's tick comes from the container
    // entrypoint loop, which that flag cannot turn off — so honouring the opt-out
    // there would report `ok` for a hermit whose loop is genuinely dead (a config
    // carried over from a host `hermitd-watchdog uninstall` before /docker-setup).
    if (wCfg.scheduler_enabled === false && runtime?.runtime_mode !== 'docker') {
      return { id: 'watchdog', status: 'ok', detail: 'watchdog: scheduler opted out' };
    }

    // Steps 0a and 0c (standalone clear, routine-hygiene compact) run
    // independent of watchdog.enabled — a hermit can have the restart tier off and
    // still depend on the scheduler tick for hygiene. Only report the "disabled
    // (opt-in)" all-clear when nothing at all needs that tick.
    const hygieneActive = config.context_hygiene?.clear?.enabled === true
      || config.context_hygiene?.compact?.enabled === true;

    if (!wCfg.enabled && !hygieneActive) {
      return { id: 'watchdog', status: 'ok', detail: 'watchdog: disabled (opt-in via config.watchdog.enabled)' };
    }

    // Ahead of the staleness gate: a unit that fails on every invocation is a
    // more specific diagnosis than "not firing", and waiting out STALE_MS to say
    // something vaguer helps nobody. Docker mode runs the loop from the container
    // entrypoint, not a systemd user unit, so it is not in scope here.
    const unitInScope = runtime?.runtime_mode === 'tmux' || runtime?.runtime_mode == null;
    const unitName = unitInScope ? watchdogUnitName(config, hermitDir) : null;
    const linuxInstall = process.platform === 'linux' && !!Bun.which('systemctl')
      && (wCfg.enabled === true || fs.existsSync(path.join(os.homedir(), '.config/systemd/user', `${unitName}.timer`)));
    const darwinInstall = process.platform === 'darwin' && wCfg.enabled === true;
    const canInstall = runtime?.runtime_mode === 'tmux' && (linuxInstall || darwinInstall);
    const repair = canInstall ? { fix: 'watchdog-install' } : {};

    if (unitName) {
      const unitStatus = checkWatchdogUnitStatus(unitName);
      if (unitStatus) {
        const { pathMissing, ...row } = unitStatus;
        return { id: 'watchdog', ...row, ...(pathMissing ? repair : {}) };
      }
    }

    const statePath = path.join(stateDir, 'watchdog-state.json');
    let consecutive = 0;
    let lastRun: string | null = null;
    let lastHygieneEval: Json = null;
    let hygieneCounts: Json = null;
    try {
      const ws = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
      consecutive = ws.consecutive_stale || 0;
      lastRun = typeof ws.last_run === 'string' ? ws.last_run : null;
      lastHygieneEval = ws.last_hygiene_eval ?? null;
      hygieneCounts = ws.hygiene_eval_counts ?? null;
    } catch {}

    // Liveness: the watchdog stamps last_run on every invocation, before any gate. A
    // missing or stale last_run means the scheduler/loop isn't firing the script — a
    // higher-severity signal than any past restart, so it takes precedence. Checked
    // even when the restart tier is off, since the hygiene tier needs the same tick.
    const STALE_MS = 20 * 60 * 1000; // ~4× the ~5 min tick interval
    const lastRunMs = lastRun ? Date.parse(lastRun) : NaN;
    const stale = !Number.isFinite(lastRunMs) || Date.now() - lastRunMs > STALE_MS;

    if (stale) {
      const mode = runtime?.runtime_mode;
      const ageNote = Number.isFinite(lastRunMs)
        ? `last ran ${Math.round((Date.now() - lastRunMs) / 60000)}m ago`
        : 'never ran';
      let remedy: string;
      if (mode === 'tmux') {
        remedy = 'run `hermitd watchdog install`';
      } else if (mode === 'docker') {
        remedy = 'recreate the container (`docker compose up -d --force-recreate`) — containers built before v1.1.11 predate the entrypoint watchdog loop';
      } else {
        remedy = 'native: run `hermitd watchdog install`; Docker: recreate the container (`docker compose up -d --force-recreate`)';
      }
      const staleLabel = wCfg.enabled ? 'enabled but not firing' : "scheduler isn't firing";
      return { id: 'watchdog', status: 'warn', ...repair, detail: `watchdog: ${staleLabel} (${ageNote}) — ${remedy}` };
    }

    if (unitName) {
      const stalePath = checkWatchdogUnitPathBaked(unitName);
      if (stalePath) return { id: 'watchdog', ...stalePath, ...repair };
    }

    const eventsPath = path.join(stateDir, 'watchdog-events.jsonl');
    const cutoff = new Date(Date.now() - 7 * MS_PER_DAY).toISOString();
    let restarts = 0;
    let plannedRestarts = 0;
    let nudges = 0;
    let rearms = 0;
    let clears = 0;
    let compacts = 0;
    try {
      const lines = fs.readFileSync(eventsPath, 'utf-8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e.ts < cutoff) continue;
          // Upgrade, rules and requested restarts are planned and announced when they happen,
          // so they don't warn. Reason format: hermitd-watchdog.ts doRestart.
          if (e.action === 'restart') {
            const reason = String(e.reason ?? '');
            if (e.requested === true || reason.startsWith('upgrade,') || reason.startsWith('rules,')) plannedRestarts++;
            else restarts++;
          }
          // 'nudge-socket' is the same wedge nudge delivered over the session's
          // inbox socket instead of typed — counting only 'nudge' would report 0
          // for every episode the socket wake resolved.
          else if (e.action === 'nudge' || e.action === 'nudge-socket') nudges++;
          else if (e.action === 'monitor-rearm') rearms++;
          else if (e.action === 'context-clear') clears++;
          else if (e.action === 'context-compact') compacts++;
        } catch {}
      }
    } catch {}

    const parts = [`restarts: ${restarts}`, `nudges: ${nudges}`, `re-arms: ${rearms}`, `clears: ${clears}`, `compacts: ${compacts}`];
    if (plannedRestarts > 0) parts.push(`planned restarts: ${plannedRestarts}`);
    if (consecutive > 0) parts.push(`stale cycles in progress: ${consecutive}`);
    // last_hygiene_eval is keyed per mechanism; the compact tier and the standalone
    // clear record one. Any other key (a retired tier's leftover `clear`) is ignored.
    for (const key of ['compact', 'standalone_clear']) {
      const ev = lastHygieneEval?.[key];
      if (!ev || typeof ev.outcome !== 'string') continue;
      const t = typeof ev.ts === 'string' ? Date.parse(ev.ts) : NaN;
      const ageSuffix = Number.isFinite(t) ? `, ${Math.round((Date.now() - t) / 60000)}m ago` : '';
      parts.push(`last hygiene eval: ${key.replace('_', '-')}/${ev.outcome}${ageSuffix}`);
    }
    // Durable first-blocker counters (each evaluation records the first guard that
    // returned, not every binding constraint): top compact outcomes so the skip mix
    // is readable from one line without a time series.
    const compactCounts = hygieneCounts?.compact;
    if (compactCounts && typeof compactCounts === 'object') {
      const since = typeof hygieneCounts.since === 'string' ? hygieneCounts.since.slice(0, 10) : '?';
      const top = Object.entries(compactCounts)
        .filter(([, n]) => typeof n === 'number')
        .sort((a: Json, b: Json) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, n]) => `${k.replace(/^skip:/, '')} ${n}`);
      if (top.length) parts.push(`compact first-blockers since ${since}: ${top.join(', ')}`);
    }
    // Recorded fixed-surface upper bound — informational only (the derivation
    // carries wake contamination, so growth between readings is not by itself a
    // surface-growth signal; no warn threshold here).
    const surfaceRec = readContextSurface(hermitDir);
    if (surfaceRec) {
      const prevNote = surfaceRec.prev ? `, prev ${kStr(surfaceRec.prev.surface_upper_bound_tokens)}` : '';
      parts.push(`surface upper bound ${kStr(surfaceRec.surface_upper_bound_tokens)} (boundary ${String(surfaceRec.boundary_at).slice(0, 10)}${prevNote})`);
    }
    const label = wCfg.enabled
      ? `enabled, last tick ${Math.round((Date.now() - lastRunMs) / 60000)}m ago`
      : 'restart tier disabled, hygiene tier active';
    const detail = `watchdog: ${label} — ${parts.join(', ')} (last 7d)`;

    if (restarts > 0 || consecutive > 0) {
      return { id: 'watchdog', status: 'warn', detail };
    }
    return { id: 'watchdog', status: 'ok', detail };
  } catch (e: any) {
    return { id: 'watchdog', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

// ----------------- Context age -----------------
// The single worst waste pattern the 2026-07-09 live-harness audit found: a session that
// never compacts, silently re-reading a huge context on every turn. 1.2.19 fixed the one
// known cause (a stuck shutdown stamp bricking both hygiene tiers), but nothing tripwires
// the *symptom* independent of cause — this check does, so a future hygiene-disabling bug
// doesn't go unnoticed for days again.
//
// Token-signal selection (promptTokensOf, isEstimateOnlyEntry) now comes from
// lib/context-signal.ts, shared with hermitd-watchdog.ts — the previous local
// mirror had drifted to prefer the turn-wide max_prompt_tokens, which on a turn
// that compacted mid-flight describes a context CC already threw away. Only the
// path-dependent helpers (session id resolution, cost-log read) stay local:
// doctor-check.ts is deliberately invocable with an explicit hermit dir
// different from CWD (see the costLog comment above).

/** Session id whose context size to judge: the resident's own Claude Code session id,
 *  stamped by startup-context.ts. Deliberately the same resolution hermitd-watchdog.ts's
 *  hygiene tiers use (resolveHygieneSessionId) — this is a tripwire for those tiers, so
 *  judging a different session's context would make it report on something they never
 *  act on. The old runtime.session_id / sessions/.status.json pair identified whichever
 *  session in the folder wrote last, not the resident (issue #916). */
function resolveContextSessionId(runtime: Json): string {
  const sid = runtime?.cc_session_id;
  return typeof sid === 'string' ? sid : '';
}

const CONTEXT_AGE_STALE_HOURS = 24;

function checkContextAge(p: DoctorPaths = PATHS) {
  const { hermitDir, stateDir, costLog } = p;
  try {
    const read = readConfigOrCovered('context-age', p);
    if ('covered' in read) return read.covered;
    const config = read.config;

    const compactCfg = config.context_hygiene?.compact;
    const threshold = compactCfg?.min_context_tokens;
    if (!compactCfg || compactCfg.enabled !== true || typeof threshold !== 'number' || threshold <= 0) {
      return { id: 'context-age', status: 'ok', detail: 'context_hygiene.compact not enabled — skipping' };
    }

    const runtimePath = path.join(stateDir, 'runtime.json');
    let runtime: Json = null;
    try { runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf-8')); } catch {}
    if (!runtime) {
      return { id: 'context-age', status: 'ok', detail: 'no active session' };
    }

    const sessionId = resolveContextSessionId(runtime);
    if (!sessionId) {
      return { id: 'context-age', status: 'ok', detail: 'active session but no session id resolvable — skipping' };
    }

    // Last non-subagent cost-log entry for this session — mirrors getLastCostLogEntry,
    // sharing its isOwnTurn match rule (lib/context-signal.ts) so the two cannot drift.
    let lastEntry: Json = null;
    if (fs.existsSync(costLog)) {
      for (const line of fs.readFileSync(costLog, 'utf-8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (isOwnTurn(e, sessionId)) lastEntry = e;
        } catch {}
      }
    }
    if (!lastEntry) {
      return { id: 'context-age', status: 'ok', detail: 'no cost-log entry for the active session yet' };
    }

    // This is a compact-tier tripwire, so it judges the same token count the compact
    // tier acts on: estimated compactible conversation (total prompt minus the recorded
    // fixed-surface upper bound, or the 50k cold-start assumption), with estimate-only
    // entries averaged (as maybeContextCompact does) rather than skipped, so a bloated
    // session whose latest turn happens to be a multi-call estimate still counts.
    const prompt = promptTokensOf(lastEntry);
    const compactible = compactibleTokens(lastEntry, readContextSurface(hermitDir)?.surface_upper_bound_tokens ?? null);
    if (compactible <= threshold) {
      return { id: 'context-age', status: 'ok', detail: `context ${kStr(prompt)} tokens (~${kStr(compactible)} compactible), at/under ${kStr(threshold)} threshold` };
    }

    const eventsPath = path.join(stateDir, 'watchdog-events.jsonl');
    let lastHygieneAt: string | null = null;
    try {
      for (const line of fs.readFileSync(eventsPath, 'utf-8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (['context-compact', 'context-clear', 'post-close-clear'].includes(e.action)
              && (!lastHygieneAt || e.ts > lastHygieneAt)) {
            lastHygieneAt = e.ts;
          }
        } catch {}
      }
    } catch {}

    const ageHours = lastHygieneAt ? (Date.now() - Date.parse(lastHygieneAt)) / 3600000 : Infinity;

    if (!Number.isFinite(ageHours) || ageHours > CONTEXT_AGE_STALE_HOURS) {
      const ageNote = lastHygieneAt ? `last hygiene event ${ageHours.toFixed(1)}h ago` : 'no hygiene event recorded yet';
      return {
        id: 'context-age',
        status: 'warn',
        detail: `context ${kStr(prompt)} tokens (~${kStr(compactible)} compactible) over ${kStr(threshold)} threshold, ${ageNote} — context hygiene may be disabled or stuck; see the watchdog check`,
      };
    }

    return { id: 'context-age', status: 'ok', detail: `context ${kStr(prompt)} tokens (~${kStr(compactible)} compactible) over threshold, hygiene fired ${ageHours.toFixed(1)}h ago` };
  } catch (e: any) {
    return { id: 'context-age', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

function checkHeartbeat(p: DoctorPaths = PATHS) {
  const { hermitDir, stateDir } = p;
  try {
    const config = readSettledConfig(hermitDir);
    const hbCfg = config.heartbeat;

    if (!hbCfg.enabled) {
      return { id: 'heartbeat', status: 'ok', detail: 'heartbeat: disabled' };
    }
    // `stop` clears the registration on purpose; that is not a missing one.
    if (effectiveHeartbeatMode(hermitDir) === 'stopped') {
      return { id: 'heartbeat', status: 'ok', detail: 'heartbeat: stopped' };
    }

    const runtimePath = path.join(stateDir, 'runtime.json');
    if (!fs.existsSync(runtimePath)) {
      return { id: 'heartbeat', status: 'ok', detail: 'heartbeat: enabled, no runtime state' };
    }
    const now = Date.now();
    const health = heartbeatHealth(hermitDir, config, now);

    const livenessPath = path.join(stateDir, 'heartbeat-liveness.json');
    let lastPeekAt: number | null = null;
    try {
      const liveness = JSON.parse(fs.readFileSync(livenessPath, 'utf-8'));
      if (typeof liveness.last_peek_at === 'string') {
        const t = Date.parse(liveness.last_peek_at);
        if (Number.isFinite(t)) lastPeekAt = t;
      }
    } catch { /* missing or unparseable */ }
    // Read after the verdict, so the file may have changed in between.
    const tickStr = lastPeekAt === null ? 'unknown' : `${Math.round((now - lastPeekAt) / 60000)}m ago`;

    if (health.reason === 'boot-mismatch') {
      return { id: 'heartbeat', status: 'fail', detail: 'heartbeat monitor registered by a previous boot — re-arm with /hermitd:heartbeat start' };
    }
    if (health.reason === 'restart-required') {
      return { id: 'heartbeat', status: 'fail', detail: DRIFT_RESTART_DETAIL('heartbeat monitor') };
    }
    if (['runtime-missing', 'interval-drift', 'command-drift'].includes(health.reason)) {
      return { id: 'heartbeat', status: 'fail', detail: `heartbeat monitor ${health.reason} — re-arm with /hermitd:heartbeat start` };
    }

    if (health.reason === 'fresh' || health.reason === 'liveness-stale') {
      if (!health.healthy) {
        return {
          id: 'heartbeat',
          status: 'fail',
          detail: `heartbeat not ticking — last tick ${tickStr}. Monitor spawned then stopped — re-arm with /hermitd:heartbeat start`,
        };
      }
      return { id: 'heartbeat', status: 'ok', detail: `heartbeat: ticking (last tick ${tickStr})` };
    }

    // No trustworthy tick. Flag once the monitor has had longer than the startup
    // grace to write its first one; otherwise it is still warming up.
    if (!health.healthy) {
      if (health.reason === 'liveness-predates-start') {
        return {
          id: 'heartbeat',
          status: 'fail',
          detail: `heartbeat liveness belongs to another registration (last tick ${tickStr}) — re-arm with /hermitd:heartbeat start`,
        };
      }
      if (health.reason !== 'liveness-absent') {
        return { id: 'heartbeat', status: 'fail', detail: `heartbeat monitor ${health.reason}. Re-arm with /hermitd:heartbeat start, then run hermitd restart on the host` };
      }
      return {
        id: 'heartbeat',
        status: 'fail',
        detail: 'heartbeat not ticking; no tick ever landed. Monitor subprocess spawn likely blocked (seccomp / nested-userns in container); shell /watch streams are dead too. Re-arm with /hermitd:heartbeat start, then run hermitd restart on the host',
      };
    }

    return { id: 'heartbeat', status: 'ok', detail: 'heartbeat: warming up — monitor registered, first tick pending' };
  } catch (e: any) {
    return { id: 'heartbeat', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

const DRIFT_RESTART_DETAIL = (leg: string) =>
  `${leg} command-drift: its supervisor is still running; restart the resident to re-register it`;

// Routine fallback owns its boot gate; monitor mode consumes the arming verdict.
function checkRoutineMonitor(p: DoctorPaths = PATHS) {
  const { stateDir, hermitDir } = p;
  try {
    const read = readConfigOrCovered('routine-monitor', p);
    if ('covered' in read) return read.covered;
    const config = read.config;

    const anyEnabled = (Array.isArray(config.routines) ? config.routines : [])
      .some((r: Json) => r && r.enabled === true);
    if (!anyEnabled) {
      return { id: 'routine-monitor', status: 'ok', detail: 'routine-monitor: no monitor-scheduled routines' };
    }

    const runtimeFilePath = path.join(stateDir, 'routine-monitor.runtime.json');
    let monRt: Json = null;
    try { monRt = JSON.parse(fs.readFileSync(runtimeFilePath, 'utf-8')); } catch { /* absent or unparseable */ }
    if (!monRt) {
      return { id: 'routine-monitor', status: 'ok', detail: 'routine-monitor: not yet loaded (run /hermitd:hermit-routines load)' };
    }
    // Read runtime presence before the mode branch so the boot gate can cover
    // croncreate-fallback too; the ok-verdict order below is unchanged.
    const runtimePath = path.join(stateDir, 'runtime.json');
    const runtimeExists = fs.existsSync(runtimePath);

    if (runtimeExists && bootMismatch(monRt.boot_id, readBootId(hermitDir))) {
      return {
        id: 'routine-monitor',
        status: 'fail',
        detail: 'routine-monitor registered by a previous boot — re-arm with /hermitd:hermit-routines load',
      };
    }

    if (monRt.mode === 'croncreate-fallback') {
      return { id: 'routine-monitor', status: 'ok', detail: 'routine-monitor: croncreate-fallback mode (first tick absent). To retry native monitoring this boot, run /hermitd:hermit-routines load --reset' };
    }
    if (!runtimeExists) {
      return { id: 'routine-monitor', status: 'ok', detail: 'routine-monitor: enabled, no runtime state' };
    }
    const now = Date.now();
    const health = routineHealth(hermitDir, now);

    const livenessPath = path.join(stateDir, 'routine-monitor-liveness.json');
    let lastPeekAt: number | null = null;
    try {
      const liveness = JSON.parse(fs.readFileSync(livenessPath, 'utf-8'));
      if (typeof liveness.last_peek_at === 'string') {
        const t = Date.parse(liveness.last_peek_at);
        if (Number.isFinite(t)) lastPeekAt = t;
      }
    } catch { /* missing or unparseable */ }

    // A tick older than started_at belongs to the previous registration: warming up, not ticking.
    if (health.healthy && lastPeekAt !== null && !(Date.parse(monRt.started_at) > lastPeekAt)) {
      const tickStr = `${Math.round((now - lastPeekAt) / 60000)}m ago`;
      return { id: 'routine-monitor', status: 'ok', detail: `routine-monitor: ticking (last tick ${tickStr})` };
    }
    if (!health.healthy) {
      if (['liveness-stale', 'liveness-absent', 'liveness-predates-start'].includes(health.reason)) {
        const tickStr = lastPeekAt === null ? 'never' : `${Math.round((now - lastPeekAt) / 60000)}m ago${health.reason === 'liveness-predates-start' ? ' (predates current monitor — stale)' : ''}`;
        return { id: 'routine-monitor', status: 'fail', detail: `routine-monitor not ticking; Monitor subprocess spawn likely blocked (seccomp / nested-userns in container). Last tick: ${tickStr}. Re-arm with /hermitd:hermit-routines load, then run hermitd restart on the host` };
      }
      if (health.reason === 'restart-required') {
        return { id: 'routine-monitor', status: 'fail', detail: DRIFT_RESTART_DETAIL('routine-monitor') };
      }
      const rearm = ['runtime-missing', 'command-drift', 'launch-drift'].includes(health.reason)
        ? '; re-arm with /hermitd:hermit-routines load'
        : '; re-arm with /hermitd:hermit-routines load, then run hermitd restart on the host';
      return { id: 'routine-monitor', status: 'fail', detail: `routine-monitor ${health.reason}${rearm}` };
    }

    return { id: 'routine-monitor', status: 'ok', detail: 'routine-monitor: warming up — monitor registered, first tick pending' };
  } catch (e: any) {
    return { id: 'routine-monitor', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

/**
 * Wake gates that are not gating.
 *
 * A `precheck` fails open: the routine wakes the session anyway, so a broken gate
 * costs no more than having none — but it also saves nothing, silently. This is the
 * only surface that says so. Deliberately its own check rather than a line on
 * routine-monitor: that one returns early in fallback mode and whenever no session
 * is active, and a gate can be failing in exactly those states.
 */
/** Gate, send and command scripts, watches and agent mods whose texts are not the reviewed text (lib/script-pins.ts). */
function checkScriptPins(p: DoctorPaths = PATHS) {
  try {
    const read = readConfigOrCovered('script-pins', p);
    if ('covered' in read) return read.covered;
    const scripts = configuredScripts(read.config, p.hermitDir);
    const watches = new Map(watchEntries(read.config).filter(w => w.enabled === true).map(w => [watchKey(w.id), watchHold(p.hermitDir, w.id, w.command)?.state ?? 'pinned']));
    const root = path.dirname(path.resolve(p.hermitDir));
    const market = readMarketplace(root);
    const early = market ? keysBeforeCore(root, market.name) : [];
    if (scripts.size === 0 && !early.length) return { id: 'script-pins', status: 'ok', detail: 'script-pins: no gate, send, command or check scripts, no watches and no agent mods' };
    const pins = readPins(p.hermitDir);
    const off: string[] = [];
    for (const [key, kind] of scripts) {
      const state = kind === 'watch' ? watches.get(key) ?? 'pinned' : pinState(p.hermitDir, key, pins).state;
      if (state === 'pinned' || state === 'missing' || (state === 'unpinned' && kind === 'send')) continue;
      off.push(`${key} (${state})`);
    }
    const counts = ['gate', 'send', 'command', 'check', 'skill', 'watch', 'mod'].map(kind => `${[...scripts.values()].filter(k => k === kind).length} ${kind}`).join(', ');
    if (!off.length && !early.length) return { id: 'script-pins', status: 'ok', detail: `script-pins: ${counts}; all match their reviewed text` };
    const parts: string[] = [];
    if (off.length) parts.push(`${off.join(', ')} not the reviewed text. A changed gate holds its routine, a changed send script sends with the approved text, a changed command script is checked before it runs, a changed mod stays off and a changed watch does not run, until a review approves it; a changed doctor check is skipped until it is restored or approved. Restore anything but a watch with \`hermitd-run script-save restore <path>\` or approve with \`hermitd-run script-save approve <path>\`.`);
    if (early.length) parts.push(`${early.join(', ')} load before hermitd, so the core mod cannot check them. Run \`hermitd-run mod-install pin-existing\` to install them after hermitd.`);
    return { id: 'script-pins', status: 'warn', detail: `script-pins: ${parts.join(' ')}` };
  } catch (e: any) {
    return { id: 'script-pins', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

const TOOL_GRANT_PREFIX = 'tool-grant:';
/** One finding per tool, whichever spelling the grants keep. */
const toolGrantId = (name: string): string => TOOL_GRANT_PREFIX + name.toLowerCase();

/** Connected tools named in the access settings. A renamed one matches no grant and is open to everyone, and only the model
 *  can see which tools there are, so it looks them up and passes back the `missing` ones. Without that lookup the row says
 *  what is `unchecked`, and `escalate` leaves earlier findings about those names alone. */
function checkToolGrants(p: DoctorPaths = PATHS, missing?: string[]): Json[] {
  const id = 'tool-grants';
  const config = readConfigOrNull(p.hermitDir);
  if (!config) return [{ id, status: 'ok', detail: 'config unreadable, see the config check', unreadable: true }];
  // Capitals make no difference in a grant, so two spellings are one tool.
  const names = toolGrants(accessPolicy(config)).filter((name, at, all) => all.findIndex(other => other.toLowerCase() === name.toLowerCase()) === at);
  if (!names.length) return [{ id, status: 'ok', detail: 'no connected tool in grants' }];
  if (!missing) return [{ id, status: 'ok', detail: `${names.length} connected tool name(s) in grants, not looked up yet`, unchecked: names }];
  const gone = names.filter(name => missing.some(other => other.toLowerCase() === name.toLowerCase()));
  return [
    { id, status: 'ok', detail: `${names.length - gone.length} of ${names.length} connected tool name(s) in grants found` },
    ...gone.map(name => ({ id: toolGrantId(name), status: 'warn', detail: `no connected tool is named ${name} now, so its grant protects nothing. The tool or its server was renamed, or the server is not connected: name it as it is now, or remove the grant` })),
  ];
}

/** Errors about the file itself: they say nothing about a script that now can run. */
const UNUSABLE_SCRIPT = new Set(['bad-config', 'outside-project', 'not-a-file', 'missing', 'not-executable']);

function checkRoutinePrecheck(p: DoctorPaths = PATHS) {
  const { hermitDir, stateDir } = p;
  try {
    const read = readConfigOrCovered('routine-precheck', p);
    if ('covered' in read) return read.covered;
    const config = read.config;

    const gated = (Array.isArray(config.routines) ? config.routines : [])
      .filter((r: Json) => r && r.enabled === true && r.precheck != null);
    if (gated.length === 0) {
      return { id: 'routine-precheck', status: 'ok', detail: 'routine-precheck: no gated routines' };
    }

    const history = readRoutineHistory(path.join(stateDir, 'routine-metrics.jsonl'), 14);
    const byId = new Map(history.routines.map((r) => [r.id, r]));
    const projectRoot = projectRootOf(hermitDir);
    const unusable: string[] = [];
    const broken: string[] = [];
    for (const routine of gated) {
      // The file itself first: a script that answered last week and is gone today
      // still has good rows in the window.
      const gate = resolveGate(routine.precheck, projectRoot);
      const problem = gate.kind === 'invalid' ? gate.detail
        : gate.kind === 'script' && !pinKey(hermitDir, String(routine.precheck)) ? 'outside-project' : null;
      if (problem) {
        unusable.push(`${routine.id} (${String(routine.precheck).trim()}: ${problem})`);
        continue;
      }
      const entry = byId.get(routine.id);
      if (!entry || entry.precheck_errors === 0) continue;
      // Fixed since its last error: the next due time is the first evidence about this script.
      if (UNUSABLE_SCRIPT.has(entry.last_precheck_error?.detail ?? '')) continue;
      // Deliberately NOT "did it fire": the gate fails open, so every error IS
      // followed by a wake and a `fired` — a fire count would suppress this check
      // in exactly the case it exists to catch. What counts is evidence the gate
      // ever *answered*: a `skipped-precheck` or `skipped-held` row (SKIP or HOLD), or a wake the
      // errors do not account for (a WAKE verdict). Neither means it never worked,
      // and every fire since has been one the operator meant to skip.
      if (entry.precheck_skips > 0 || entry.starts > entry.precheck_errors || entry.dispatches > entry.precheck_errors) continue;
      broken.push(`${routine.id} (${entry.precheck_errors}x ${entry.last_precheck_error?.detail ?? 'unspecified'})`);
    }

    let monRt: Json = null;
    try { monRt = JSON.parse(fs.readFileSync(path.join(stateDir, 'routine-monitor.runtime.json'), 'utf-8')); } catch { /* absent */ }
    const fallback = monRt && monRt.mode === 'croncreate-fallback';

    const parts: string[] = [];
    if (unusable.length) parts.push(`check script cannot run for ${unusable.join(', ')}, so the routine runs without its check. Point the routine at the right script or make the script executable. Bring back a missing approved script with \`hermitd-run script-save restore <path>\`.`);
    if (broken.length) parts.push(`gate never succeeded for ${broken.join(', ')} — every fire woke the session. Check the script from ${hermitDir}'s project root.`);
    if (parts.length) return { id: 'routine-precheck', status: 'warn', detail: `routine-precheck: ${parts.join(' ')}` };
    if (fallback) {
      return {
        id: 'routine-precheck',
        status: 'ok',
        detail: `routine-precheck: ${gated.length} gated routine(s), croncreate-fallback mode — prechecks run after the wake, so no zero-token skips`,
      };
    }
    return { id: 'routine-precheck', status: 'ok', detail: `routine-precheck: ${gated.length} gated routine(s), none broken` };
  } catch (e: any) {
    return { id: 'routine-precheck', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

const PINNED_CACHE_PATH = /plugins\/cache\/[^/\s'"`]+\/([^/\s'"`]+)\/(\d+\.\d+\.\d+[^/\s'"`]*)(?:\/scripts(?:\/([\w-]+)\.(?:ts|sh))?)?/g;
const PINNED_SCAN_DIRS = ['.claude/skills', '.claude/commands', '.claude/agents'];
const PINNED_MAX_BYTES = 256 * 1024;

/** Saved skills, routines and watches that call a versioned plugin cache path run that
 *  old version until the cache drops it, then break. Warn with the stable command; edit nothing. */
function checkStalePluginPath(p: DoctorPaths = PATHS) {
  const id = 'stale-plugin-path';
  try {
    const core = readCoreName(p.pluginRoot);
    const project = path.dirname(p.hermitDir);
    const hits = new Set<string>();
    const scan = (where: string, text: unknown) => {
      if (typeof text !== 'string') return;
      for (const [, plugin, version, script] of text.matchAll(PINNED_CACHE_PATH)) {
        const fix = plugin !== core ? `pins ${plugin} ${version}; it stops working when that version leaves the plugin cache`
          : `pins ${plugin} ${version}; call ${script ? `.hermit/bin/hermitd-run ${script}` : 'each core script as .hermit/bin/hermitd-run <name>'}`;
        hits.add(`${where} ${fix}`);
      }
    };
    const scanFile = (where: string, file: string) => {
      try { if (fs.statSync(file).size <= PINNED_MAX_BYTES) scan(where, fs.readFileSync(file, 'utf8')); } catch { /* unreadable */ }
    };
    const walk = (dir: string) => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (!entry.name.startsWith('.') && entry.name !== 'node_modules') walk(full); }
        else if (entry.isFile()) scanFile(path.relative(project, full), full);
      }
    };
    for (const dir of PINNED_SCAN_DIRS) walk(path.join(project, dir));
    const config = readConfigOrNull(p.hermitDir) ?? {};
    for (const r of Array.isArray(config.routines) ? config.routines : []) {
      scan(`routine ${r?.id} skill`, r?.skill);
      // A precheck is a project-relative script path, so the pin sits in the script.
      const gate = resolveGate(r?.precheck, project);
      if (gate.kind === 'script') scanFile(`routine ${r?.id} precheck ${String(r.precheck).trim()}`, gate.abs);
    }
    for (const m of Array.isArray(config.monitors) ? config.monitors : []) scan(`monitor ${m?.id} command`, m?.command);
    if (!hits.size) return { id, status: 'ok', detail: 'no saved file pins a versioned plugin path' };
    const list = [...hits];
    const shown = list.slice(0, 5).join('; ') + (list.length > 5 ? `; +${list.length - 5} more` : '');
    return { id, status: 'warn', detail: `${id}: ${shown}` };
  } catch (e: any) {
    return { id, status: 'warn', detail: `check failed: ${e.message}` };
  }
}

function checkRawSize(p: DoctorPaths = PATHS) {
  const { hermitDir, stateDir } = p;
  try {
    const rawDir = path.join(hermitDir, 'raw');
    if (!fs.existsSync(rawDir)) {
      return { id: 'raw-size', status: 'ok', detail: 'raw/ absent' };
    }

    let bytes = 0;
    let rawFileCount = 0;
    for (const entry of fs.readdirSync(rawDir, { withFileTypes: true })) {
      if (entry.isFile()) {
        if (/^[^.].*\.(md|json)$/.test(entry.name)) rawFileCount++;
        try { bytes += fs.statSync(path.join(rawDir, entry.name)).size; } catch {}
      }
    }
    const archiveDir = path.join(rawDir, '.archive');
    if (fs.existsSync(archiveDir)) {
      for (const entry of fs.readdirSync(archiveDir, { withFileTypes: true })) {
        if (entry.isFile()) {
          try { bytes += fs.statSync(path.join(archiveDir, entry.name)).size; } catch {}
        }
      }
    }

    const mb = bytes / (1024 * 1024);
    const WARN_MB = 50;

    let lastRawArchive: string | null = null;
    try {
      const rt = JSON.parse(fs.readFileSync(path.join(stateDir, 'runtime.json'), 'utf8'));
      lastRawArchive = rt.last_raw_archive_at ?? null;
    } catch {}
    const archiveDays = daysSince(lastRawArchive);
    const sizeWarn = mb > WARN_MB;
    const staleWarn = rawFileCount > 0 && (archiveDays === null || archiveDays > 14);

    if (sizeWarn || staleWarn) {
      const parts: string[] = [];
      if (sizeWarn) parts.push(`${mb.toFixed(1)} MB (>${WARN_MB} MB threshold)`);
      if (staleWarn) parts.push(archiveDays === null ? 'archive-raw has never run' : `archive-raw last ran ${archiveDays.toFixed(0)}d ago`);
      return { id: 'raw-size', status: 'warn', detail: `raw/: ${parts.join('; ')}. Run .hermit/bin/hermitd-run archive-raw .hermit` };
    }

    return {
      id: 'raw-size', status: 'ok',
      detail: `raw/ ${mb.toFixed(1)} MB, archive-raw ${archiveDays !== null ? `${archiveDays.toFixed(0)}d ago` : 'never run'}`,
    };
  } catch (e: any) {
    return { id: 'raw-size', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

// ----------------- Credential expiry -----------------
//
// Claude Code's own OAuth *access* token is intentionally NOT checked here: it
// refreshes silently via the long-lived refresh token roughly every 8h with
// no operator action, so warning on its expiresAt was a false alarm (confirmed
// live — unattended hermits rewrite .credentials.json hours after boot with no
// /login run).
//
// A `claude setup-token` credential is the opposite case and IS checked: the
// hermit mints it, it lasts a year, nothing refreshes it, and renewal needs a
// human browser tap. Core declares it like any other credential — via its own
// hermit-meta.json — so this check covers core plus every sibling plugin that
// declares an expiry_probe.

function checkCredentialExpiry(p: DoctorPaths = PATHS) {
  try {
    const sib = probeDeclaredCredentials(p.pluginRoot);
    // The mode is a config question, so the note needs the config. An unreadable one
    // resolves from the volume, which is the same answer the probe itself used.
    const config = readConfigOrNull(p.hermitDir) ?? {};
    const stray = strayTokenNote(config);
    const parts = [...sib.badNotes];
    if (stray) parts.push(stray);
    const status = parts.length > 0 ? 'warn' : 'ok';
    if (sib.okCount > 0) parts.push(`${sib.okCount} plugin credential(s) ok`);
    if (parts.length === 0) parts.push('no plugin declares a credential to probe');
    return { id: 'credential-expiry', status, detail: parts.join('; ') };
  } catch (e: any) {
    return { id: 'credential-expiry', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

function checkChromeAuth(p: DoctorPaths = PATHS) {
  try {
    const note = chromeAuthNote(readConfigOrNull(p.hermitDir) ?? {});
    return { id: 'chrome-auth', status: note ? 'warn' : 'ok', detail: note ?? 'no Chrome and auth mode conflict' };
  } catch (e: any) {
    return { id: 'chrome-auth', status: 'warn', detail: `check failed: ${e.message}` };
  }
}

function checkBrowser(p: DoctorPaths = PATHS, options: BrowserPrerequisiteOptions & { deployment?: 'container' | 'docker_host' | 'host'; marker?: () => boolean; drift?: typeof browserHostDrift; replaced?: () => boolean } = {}) {
  const id = 'browser';
  try {
    if (!browserEnabled(p.hermitDir)) return { id, status: 'ok', detail: 'managed browser disabled' };
    const deployment = options.deployment ?? browserDeployment(p.hermitDir);
    if (deployment !== 'host') {
      const marker = options.marker ?? (() => deployment === 'container' ? fs.existsSync('/etc/hermit/managed-browser')
        && fs.readFileSync('/etc/hermit/managed-browser', 'utf8').split('\n').includes('display=plugin')
        : Bun.spawnSync(browserImageProbe(path.join(p.hermitDir, '../docker-compose.hermit.yml')), { timeout: 5000, stdout: 'ignore', stderr: 'ignore' }).exitCode === 0);
      if (!marker()) return { id, status: 'warn', detail: 'managed browser image missing; run hermitd update on the host' };
      // The container cannot see the host's Tailscale; the host-side hermitd doctor checks it.
      return (deployment === 'docker_host' && hostDriftRow(p, options.drift)) || { id, status: 'ok', detail: 'managed browser image present' };
    }
    const linux = (options.platform ?? browserHostPlatform()) === 'linux';
    const missing = browserHostPrerequisite({ systemChrome: linux ? systemChrome(p.hermitDir, 'linux') : null, ...options });
    if (missing) return { id, status: 'warn', detail: `${missing}; run hermitd run browser-host in the host terminal` };
    if (linux && (options.replaced ?? (() => persistentChromeReplaced(p.hermitDir, 'host')))()) {
      return { id, status: 'warn', detail: "Chrome was updated on disk while the agent's browser was running; it loads the update at its next start, after the idle close or now with .hermit/bin/hermitd-run browser-agent close" };
    }
    const runtimeMode = browserRuntimeMode(p.hermitDir);
    if (runtimeMode === 'tmux' && linux) {
      const display = readJson(path.join(p.stateDir, 'browser-display.json'));
      if (!display?.display || !display.vncSocket || !fs.existsSync(display.vncSocket)) return { id, status: 'warn', detail: 'browser display missing; run hermitd run browser-host in the host terminal' };
    }
    return hostDriftRow(p, options.drift) ?? { id, status: 'ok', detail: 'managed browser ready' };
  } catch (error: any) { return { id, status: 'warn', detail: `browser check: ${error.message}; run hermitd run browser-host in the host terminal` }; }
}

/** Phone sign-in links name browser.host; after a move they point at the old machine. */
function hostDriftRow(p: Pick<DoctorPaths, 'hermitDir'>, drift: typeof browserHostDrift = browserHostDrift, id = 'browser') {
  const browser = readConfigOrNull(p.hermitDir)?.browser ?? {};
  if (browser.port && !hasController(p.hermitDir, true)) return { id, status: 'warn', detail: 'Tailscale needs a tailscale:<login> with browser:control' };
  const what = drift(browser);
  return what ? { id, status: 'warn', detail: `${what}; run hermitd run browser-host on the host the agent runs on` } : null;
}

/** Can a takeover link be sent, and does the fixed address still reach this agent? */
async function checkBrowserLink(p: DoctorPaths = PATHS, reach = linkReach, container = isContainer()) {
  const id = 'browser-link';
  const warn = (detail: string) => ({ id, status: 'warn', detail });
  const config = readConfigOrNull(p.hermitDir);
  const browser = config?.browser ?? {};
  const route = linkRoute(browser);
  if (!route) return { id, status: 'ok', detail: 'takeover links are off' };
  if (!hasController(p.hermitDir, false)) return warn('takeover links need a person with browser:control on a channel');
  if (!handbackWatched(config)) return warn('takeover links are on but the browser-handback monitor is missing; set it up with /hermitd:browser setup');
  if (route === 'temporary') return { id, status: 'ok', detail: 'temporary takeover links on' };
  const setup = 'run hermitd run browser-host on the host the agent runs on';
  const host = linkHost(browser.link_url);
  if (!host) return warn('browser.link_url is not a plain https address; correct it with /hermitd:hermit-settings browser-link-url');
  if (!browser.link_port) return warn(`the takeover link address has no local port; ${setup}`);
  const probe = readJson(path.join(p.stateDir, 'browser-display.json'))?.linkProbe;
  if (!probe) return warn(`the browser viewer is not running, so https://${host} cannot answer; ${setup}`);
  const result = await reach(`https://${host}`, probe);
  if (result === 'ready') return { id, status: 'ok', detail: `https://${host} reaches this agent` };
  // The network guard keeps a container from its own public address, which proves nothing about the address.
  if (result === 'unreachable' && container && config?.docker?.security?.network?.enabled === true) return { id, status: 'ok', detail: `https://${host} not checked from inside the network guard; run hermitd doctor on the host` };
  return warn(result === 'other' ? `https://${host} answers, but not from this agent; point it at http://127.0.0.1:${browser.link_port}`
    : `https://${host} cannot be reached from here; check its tunnel or proxy, which should point at http://127.0.0.1:${browser.link_port}`);
}

function checkTranscription(p: DoctorPaths = PATHS, options: Partial<ReadinessOptions> = {}) {
  const id = 'transcription';
  try {
    const result = readiness({ projectRoot: path.dirname(p.hermitDir), hermitDir: p.hermitDir, docker: isContainer(), ...options });
    const status = ['disabled', 'ready', 'first_use', 'unavailable'].includes(result.status) ? 'ok' : 'warn';
    const next = result.status === 'failed' ? '; next: .hermit/bin/hermitd-run transcribe --prepare' : '';
    return { id, status, detail: result.reason + next };
  } catch (error: any) {
    return { id, status: 'warn', detail: `${error.message}; next: .hermit/bin/hermitd-run transcribe --prepare` };
  }
}

// ----------------- Model pricing known -----------------

// Shared by the two config-reading checks below: config.json's own validity is
// checkConfig()'s job, so a missing/unreadable file here is 'ok', not a second
// failure for the same root cause.
function readConfigOrCovered(id: string, p: DoctorPaths): { config: Json } | { covered: { id: string; status: string; detail: string } } {
  const { hermitDir } = p;
  if (!configExists(hermitDir)) {
    return { covered: { id, status: 'ok', detail: 'config.json absent (covered by config check)' } };
  }
  const config = readConfigOrNull(hermitDir);
  if (config === null) {
    return { covered: { id, status: 'ok', detail: 'config.json unreadable (covered by config check)' } };
  }
  return { config };
}

function checkModelPricingKnown(p: DoctorPaths = PATHS) {
  const { costLog } = p;
  try {
    const read = readConfigOrCovered('model-pricing-known', p);
    if ('covered' in read) return read.covered;
    const config = read.config;

    // A configured model is priced iff resolvePricing(m).exact — full ids and
    // dated snapshots (`<key>-YYYYMMDD`) hit the table. Config aliases
    // sonnet|opus|haiku|fable are the documented config values and also pass
    // (they resolve via tier substring with exact:false). Anything else,
    // including claude-nova-9, is named.
    const ALIASES = new Set(['fable', 'opus', 'sonnet', 'haiku']);
    const isPriced = (m: string) => resolvePricing(m).exact || ALIASES.has(m.toLowerCase());
    const unknown: string[] = [];
    const seen = new Set<string>();
    const consider = (m: unknown, where: string) => {
      if (typeof m !== 'string' || !m || isPriced(m)) return;
      const key = `${m}|${where}`;
      if (seen.has(key)) return;
      seen.add(key);
      unknown.push(`"${m}" (${where})`);
    };

    consider(config.model, 'config.model');
    for (const r of Array.isArray(config.routines) ? config.routines : []) {
      consider(r?.model, `routines[${r?.id ?? '?'}].model`);
    }
    consider(config.heartbeat?.model, 'heartbeat.model');

    const since = new Date(Date.now() - 7 * MS_PER_DAY).toISOString().slice(0, 10);

    // One pass: `cost-log.jsonl` is never pruned or rotated and only grows over the
    // hermit's life, so both the unknown-model names and the model_unpriced count come
    // out of the same read, against the same date window.
    let unpricedRows = 0;
    if (fs.existsSync(costLog)) {
      for (const line of fs.readFileSync(costLog, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if ((entry.timestamp || '').slice(0, 10) < since) continue;
          consider(entry.model, 'cost-log');
          if (entry.model_unpriced) unpricedRows += 1;
        } catch {}
      }
    }

    const verified = `pricing verified ${PRICING_VERIFIED}`;
    const unpricedBit = `${unpricedRows} unpriced log row${unpricedRows === 1 ? '' : 's'} in last 7d`;
    if (unknown.length > 0) {
      return {
        id: 'model-pricing-known', status: 'warn',
        detail: `unpriced model(s): ${unknown.join(', ')} ; cost tracking silently falls back to the matching tier's current model (sonnet-5 if no tier matches); ${unpricedBit}; ${verified}. Run hermitd update on the host for new prices`,
      };
    }
    return { id: 'model-pricing-known', status: 'ok', detail: `all configured models known to the pricing table; ${unpricedBit}; ${verified}` };
  } catch (e: any) {
    return { id: 'model-pricing-known', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

function checkChannelSendPath(p: DoctorPaths = PATHS) {
  const id = 'channel-send-path';
  const tier = 2;
  const read = readConfigOrCovered(id, p);
  if ('covered' in read) return { ...read.covered, tier };
  const config = read.config;
  const missing = getEnabledChannels(config).filter(name => !DIRECT_SEND_CHANNELS.includes(name) && !config.channels[name].send_script);
  return missing.length
    ? { id, tier, status: 'warn', detail: `${missing.join(', ')} lack a send_script. Command results go through the model, script command output is dropped, and script-owned notices cannot be sent there. Set channels.<name>.send_script for each missing channel` }
    : { id, tier, status: 'ok', detail: 'Every enabled channel has a send path.' };
}

function checkPassiveChats(p: DoctorPaths = PATHS) {
  const id = 'passive-chats';
  const tier = 2;
  const note = 'Discord threads follow the parent; forum channels are unsupported.';
  try {
    const config = readConfigOrNull(p.hermitDir);
    const warnings: string[] = [];
    const notes: string[] = [];
    for (const [name, channel] of Object.entries<Json>(config?.channels ?? {})) {
      if (!Array.isArray(channel?.passive_chats) || !channel.passive_chats.length) continue;
      if (!isLoggingEnabled(config, name)) {
        warnings.push(`${name}: set log_chats: true for this channel or enable channel_log_enabled to record passive chats`);
      }
      // Both halves of the wake gate, outside the access.json try so a state-dir
      // problem can't hide them. Without an identity no mention can ever match and
      // the chat is silently dead; without a list every member's mention wakes it.
      if (!channel.bot_user_id && !channel.bot_username && !channel.attributes?.mentioned) {
        warnings.push(`${name}: set bot_user_id via /channel-setup — no mention can match, so a passive chat never wakes`);
      }
      if (!Array.isArray(channel.allowed_users)) {
        warnings.push(`${name}: set allowed_users; without it any member who mentions the bot wakes it. Check access with /hermitd:channel-access`);
      }
      try {
        const { groups = {} } = readAccess(path.join(channelStateDir(p.hermitDir, name, channel), 'access.json'));
        for (const chat of channel.passive_chats) {
          if (!Object.hasOwn(groups, chat)) {
            warnings.push(`${name} chat ${chat}: add groups.${chat} with requireMention:false and allowFrom:[] in access.json`);
            continue;
          }
          const group = groups[chat];
          if (group.requireMention !== false) warnings.push(`${name} chat ${chat}: set requireMention:false in access.json`);
          if (group.allowFrom?.length) warnings.push(`${name} chat ${chat}: set allowFrom:[] in access.json`);
        }
      } catch (error) {
        if (name !== 'discord' && name !== 'telegram' && error instanceof Error
          && ['no_access_file', 'access_format_unsupported'].includes(error.message)) {
          notes.push(`${name}: verify in the plugin's own access settings`);
        } else {
          warnings.push(`${name} chats ${channel.passive_chats.join(', ')}: could not verify access.json; check the plugin state directory and group settings`);
        }
      }
    }
    return { id, tier, status: warnings.length ? 'warn' : 'ok', detail: [...warnings, ...notes, note].join('; ') };
  } catch {
    return { id, tier, status: 'warn', detail: `could not verify passive chats; ${note}. Check access with /hermitd:channel-access` };
  }
}

// Who may do what and where messages go, where the lab's settings do not have the effect they read as. An empty list is
// a choice, and work kept on the host is too, so neither is a warning.
function checkChatAccess(p: DoctorPaths = PATHS) {
  const id = 'chat-access';
  const tier = 2;
  try {
    const config = readConfigOrNull(p.hermitDir) ?? {};
    const policy = accessPolicy(config);
    // A pairing holds whatever state the access settings are in.
    const paired = new Map<string, string[]>();
    const leftover: string[] = [];
    const unchecked: string[] = [];
    for (const [name, channel] of Object.entries<Json>(config.channels ?? {})) {
      if (!channel || typeof channel !== 'object') continue;
      if (channel.enabled === false) { unchecked.push(`${name} (off)`); continue; }
      let users: string[];
      try { users = [...new Set(readAccess(path.join(channelStateDir(p.hermitDir, name, channel), 'access.json')).allowFrom ?? [])]; } catch { unchecked.push(`${name} (its access list cannot be read)`); continue; }
      paired.set(name, users);
      const left = users.filter(user => !admitted(config, name, user));
      if (left.length) leftover.push(`paired and not in the channel's allowed_users, so they can still approve tool use but the agent does not answer them: ${left.map(user => `${name}:${user}`).join(', ')}; unpair them if they left, or add them back to allowed_users`);
    }
    const note = unchecked.length ? [`not checked who can approve tool use on ${unchecked.join(', ')}`] : [];
    // As written: settling drops an old command list, which shows the upgrade is still to come.
    const written = readConfigRaw(p.hermitDir) ?? {};
    const inactive = inactiveAccessWarning(written) ?? accessMarkError(written);
    if (inactive) return { id, tier, status: 'warn', detail: [inactive, ...leftover, ...note].join('; ') };
    if (policy.state !== 'configured') return { id, tier, status: 'warn', detail: ['the upgrade has not moved the access settings yet, so only member rights work in chat and the agent\'s own messages stay on the host; finish the upgrade on the host', ...leftover, ...note].join('; ') };
    const warnings = [...leftover];
    for (const kind of new Set([...SEND_KINDS.keys(), ...Object.keys(policy.send)])) {
      // No home chat yet is how every agent starts.
      const closed = destinationsFor(config, policy, kind).closed.filter(name => name !== 'home' || Object.hasOwn(policy.routes, name));
      if (closed.length) warnings.push(`${kind} messages cannot reach ${closed.join(', ')}: the chat's channel is off or missing`);
    }
    const named = [policy.groups, policy.grants, ...Object.values(policy.chat_grants)].flatMap(map => Object.values(map).flat()).filter(isPerson);
    const shutOut = [...new Set([...named, ...Object.entries(policy.operators).flatMap(([channel, ids]) => ids.map(user => `${channel}:${user}`))])]
      .filter(person => { const { source } = parseKey(person); return config.channels?.[source]?.enabled !== false && !admitted(config, source, person.slice(source.length + 1)); });
    if (shutOut.length) warnings.push(`named in a rule but not in the channel's allowed_users, so the agent does not answer them: ${shutOut.join(', ')}`);
    for (const chat of questionChats(config, policy)) {
      const { source: name, chat: chatId } = parseKey(chat);
      const channel = config.channels?.[name];
      if (!channel || channel.enabled === false) continue;
      const place = { source: name, conversation: chat, chatId, parent: { status: 'none' as const } };
      const holds = (item: string) => item === 'members' || item.includes(':') || (item === 'operators' ? policy.operators[name] : policy.groups[item])?.length;
      if (!ruleFor(config, policy, place, 'answer:questions').lists.every(list => list.some(holds))) continue;
      // The same rule `task answer` decides with.
      const missing = (paired.get(name) ?? []).filter(user => admitted(config, name, user) && !may(config, policy, { ...place, user, verified: user, alone: true }, 'answer:questions').allowed);
      if (missing.length) warnings.push(`${name}: ${missing.length} paired ${missing.length === 1 ? 'person' : 'people'} can approve tool use but cannot answer the agent's questions; give them the answer:questions right if they should`);
    }
    return { id, tier, status: warnings.length ? 'warn' : 'ok', detail: [...(warnings.length ? warnings : ['who may do what and where messages go work as set']), ...note].join('; ') };
  } catch {
    return { id, tier, status: 'warn', detail: 'could not check who may do what. See it with /hermitd:channel-access' };
  }
}

function checkMemorySize(p: DoctorPaths = PATHS) {
  const CLAUDE_WARN_LINES = 200;
  const MEMORY_WARN_LINES = 160;
  const MEMORY_WARN_BYTES = 20 * 1024;
  const projectRoot = path.dirname(p.hermitDir);

  // A file saved with a trailing newline (the editor norm) has one more
  // split() element than `wc -l` counts, which would trip every threshold a
  // line early. Drop the trailing blank so the count matches what the operator
  // sees on disk.
  const countLines = (text: string): number => {
    const segments = text.split(/\r?\n/);
    return segments[segments.length - 1] === '' ? segments.length - 1 : segments.length;
  };

  try {
    const parts: string[] = [];
    for (const name of ['CLAUDE.md', 'CLAUDE.local.md']) {
      const filePath = path.join(projectRoot, name);
      if (!fs.existsSync(filePath)) continue;
      try {
        const text = fs.readFileSync(filePath, 'utf8');
        const lines = countLines(text);
        if (lines >= CLAUDE_WARN_LINES) {
          parts.push(`${name}: ${lines} lines (>=${CLAUDE_WARN_LINES}); trim it with Claude Code's own /doctor (not /hermit-doctor): send it from chat or type it in a terminal session`);
        }
      } catch (e: any) {
        parts.push(`${name}: unreadable (${e.message}). Check file permissions`);
      }
    }

    // Goes through lib/cc-compat.ts so the key scheme and config-dir resolution stay
    // sourced from one place. Getting either wrong makes this leg read as a
    // permanent, silent "ok" rather than failing loudly.
    // Known gap: a doctor run whose project root is a *linked git worktree* finds
    // nothing here — Claude Code writes transcripts under the worktree's own key
    // but keeps auto-memory under the main checkout's key, so MEMORY.md never
    // exists at the worktree key and this leg stays silently "ok". Only affects
    // hermits driven from a worktree; a normally-installed hermit is unaffected.
    const memoryPath = path.join(readableMemoryDir(p.hermitDir), 'MEMORY.md');
    // Auto-memory loads only MEMORY.md's first 200 lines or 25 KB, whichever
    // comes first, and drops the rest with no notice. The thresholds sit at 80%
    // of that cap so there is room to consolidate before entries start vanishing.
    if (fs.existsSync(memoryPath)) {
      try {
        const memory = fs.readFileSync(memoryPath, 'utf8');
        const lines = countLines(memory);
        const bytes = Buffer.byteLength(memory, 'utf8');
        const bounds: string[] = [];
        if (lines >= MEMORY_WARN_LINES) bounds.push(`${lines} lines (>=${MEMORY_WARN_LINES} line threshold)`);
        if (bytes >= MEMORY_WARN_BYTES) bounds.push(`${(bytes / 1024).toFixed(1)} KB (>=${MEMORY_WARN_BYTES / 1024} KB byte threshold)`);
        if (bounds.length > 0) {
          parts.push(`MEMORY.md: ${bounds.join('; ')}; approaching the 200-line / 25 KB hard cap (whichever comes first is silently truncated). Ask the agent to shorten it`);
        }
      } catch (e: any) {
        parts.push(`MEMORY.md: unreadable (${e.message}). Check file permissions`);
      }
    }

    if (parts.length > 0) {
      return { id: 'memory-size', status: 'warn', detail: parts.join('; ') };
    }
    return { id: 'memory-size', status: 'ok', detail: 'project CLAUDE files and auto-memory below warning thresholds' };
  } catch (e: any) {
    return { id: 'memory-size', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

// ----------------- Context scan -----------------
// Reads the record startup-context.ts writes on every SessionStart: which
// injected entries (compiled/ bodies, catalog summaries, OPERATOR/task records
// excerpts, last report) tripped the credential scan and were blocked.
// The scan itself never mutates files — this check just surfaces its verdict.

function checkContextScan(p: DoctorPaths = PATHS) {
  const { stateDir } = p;
  try {
    const scanPath = path.join(stateDir, 'context-scan.json');
    if (!fs.existsSync(scanPath)) {
      return { id: 'context-scan', status: 'ok', detail: 'no scan record yet (written on next session start)' };
    }
    const d = JSON.parse(fs.readFileSync(scanPath, 'utf-8'));
    const hits = Array.isArray(d.hits) ? d.hits : [];
    if (hits.length === 0) {
      return { id: 'context-scan', status: 'ok', detail: 'startup injection clean' };
    }
    const sources = [...new Set(hits.map((h: Json) => String(h.source)))];
    const shown = sources.slice(0, 3).join(', ') + (sources.length > 3 ? ', …' : '');
    return {
      id: 'context-scan', status: 'warn',
      detail: `${hits.length} blocked entr${hits.length === 1 ? 'y' : 'ies'} in startup injection (${shown}) — content stays on disk; inspect or remove the flagged files`,
    };
  } catch (e: any) {
    return { id: 'context-scan', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

// ----------------- Routine cost -----------------
// Flags expensive-outlier routines (e.g. a "light" haiku routine that turns out to read
// broad state and costs $15/run) so they surface without manually cross-referencing
// cost-log.jsonl by hand. See docs/routine-authoring.md.

function medianOf(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function checkRoutineCost(p: DoctorPaths = PATHS) {
  const { costLog } = p;
  try {
    const read = readConfigOrCovered('routine-cost', p);
    if ('covered' in read) return read.covered;
    const config = read.config;

    const routines: Array<{ id: string }> = (Array.isArray(config.routines) ? config.routines : [])
      .filter((r: Json) => r && typeof r.id === 'string' && r.enabled !== false);
    if (routines.length === 0) {
      return { id: 'routine-cost', status: 'ok', detail: 'no enabled routines configured' };
    }

    const ledger = scanRoutineLedger(costLog);
    if (ledger.size === 0) {
      return { id: 'routine-cost', status: 'ok', detail: 'no attribution-v2 cost rows yet — insufficient history' };
    }

    // Both cost and runs come from scanRoutineLedger's single v2 population — see the
    // contract there. Iterating configured routine ids also filters classifier artifacts
    // (e.g. a stray "routine:fired" source) and keeps the co-fire `routine:multi` bucket
    // out of the per-routine comparison, so a shared wake turn can neither be charged to
    // one participant nor appear as a zero-cost peer.
    const MIN_RUNS = 3; // avoid divide-by-small-N false positives
    const perRun: Array<{ id: string; costPerRun: number }> = [];
    for (const r of routines) {
      const entry = ledger.get(`routine:${r.id}`);
      if (!entry || entry.runs < MIN_RUNS) continue;
      perRun.push({ id: r.id, costPerRun: entry.cost / entry.runs });
    }

    if (perRun.length < 2) {
      return { id: 'routine-cost', status: 'ok', detail: `only ${perRun.length} routine(s) with ≥${MIN_RUNS} attribution-v2 runs — need ≥2 to compare` };
    }

    const floor = typeof config.doctor?.routine_cost_floor_usd === 'number' ? config.doctor.routine_cost_floor_usd : 2;

    // Compare the costliest routine against the median of its PEERS (itself excluded).
    // Including the candidate in the median lets a lone outlier drag the median toward
    // itself — with only two routines that makes 3×median mathematically unreachable, so a
    // genuinely expensive routine in a small fleet would never trip the gate.
    const sorted = perRun.sort((a, b) => a.costPerRun - b.costPerRun);
    const worst = sorted[sorted.length - 1];
    const peerMedian = medianOf(sorted.slice(0, -1).map((peer) => peer.costPerRun));
    const threshold = Math.max(peerMedian * 3, floor);

    if (worst.costPerRun > threshold) {
      return {
        id: 'routine-cost', status: 'warn',
        detail: `${worst.id} $${worst.costPerRun.toFixed(2)}/run vs peer median $${peerMedian.toFixed(2)} (threshold $${threshold.toFixed(2)}); audit what it reads. Use /hermitd:hermit-routines to change or pause it`,
      };
    }
    return { id: 'routine-cost', status: 'ok', detail: `${perRun.length} routine(s) compared, none over $${threshold.toFixed(2)}/run` };
  } catch (e: any) {
    return { id: 'routine-cost', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

function checkKeepalive(p: DoctorPaths = PATHS) {
  const id = 'keep-alive';
  try {
    const now = Date.now();
    const { count, spend, rewrites, avoided, misses } = scanKeepaliveWindow(p.costLog, now - 7 * 86400000, now);
    if (count === 0) return { id, status: 'ok', detail: 'No keep-alives in the last 7 days' };
    const config = readSettledConfig(p.hermitDir);
    const floor = config.doctor.routine_cost_floor_usd ?? 2;
    const overEstimate = spend > avoided && spend > floor;
    const details = [
      `Last 7 days: ${count} keep-alive(s), $${spend.toFixed(2)} spent, ${rewrites} estimated rewrite(s) avoided worth $${avoided.toFixed(2)} at list price`,
    ];
    if (misses) details.push(`${misses} cache miss(es)`);
    if (overEstimate) details.push('spend exceeds estimated savings');
    if (misses || overEstimate) details.push('Set context_hygiene.keep_alive.enabled: false to turn it off');
    return { id, status: misses || overEstimate ? 'warn' : 'ok', detail: details.join('. ') };
  } catch (e: any) {
    return { id, status: 'fail', detail: `check failed: ${e.message}` };
  }
}

// ----------------- Channel liveness -----------------
// Core's first direct outward egress: one token-authed liveness call per
// enabled channel. Never surface fetch error messages or probe URLs in
// `detail` — Telegram embeds the bot token in the request URL.

const LIVENESS_TIMEOUT_MS = Number(process.env.HERMIT_DOCTOR_LIVENESS_TIMEOUT_MS) || 5000;

async function checkChannelLiveness(p: DoctorPaths = PATHS) {
  const { hermitDir } = p;
  try {
    const read = readConfigOrCovered('channel-liveness', p);
    if ('covered' in read) return read.covered;
    const config = read.config;

    const channels = config.channels && typeof config.channels === 'object' ? config.channels : {};
    // Reuse lib/channel-config's canonical enumeration: it iterates dict-valued
    // channel entries only (so the `channels.primary` string pointer is skipped
    // generically, no name hardcoding) and applies the same pyTruthy default-on
    // `enabled` semantics used everywhere else.
    const enabled = getEnabledChannels(config);

    if (enabled.length === 0) {
      return { id: 'channel-liveness', status: 'ok', detail: 'no channels configured — probe skipped' };
    }

    // Probe every channel concurrently — each fetch is independent (own token,
    // own URL, own timeout), so serializing them would add up to N × timeout
    // of dead wall-clock time to every doctor run for no correctness benefit.
    const results = await Promise.all(enabled.map(async (name): Promise<{ note: string; severity: 'warn' | 'fail' | null }> => {
      const buildProbe = CHANNEL_PROBES[name];
      if (!buildProbe) {
        return { note: `${name}: no liveness probe for this platform — not checked`, severity: null };
      }
      const token = readChannelToken(hermitDir, name, channels[name]);
      if (!token) {
        return { note: `${name}: no token configured — run /channel-setup`, severity: 'warn' };
      }
      const probe = buildProbe(token);
      try {
        const resp = await fetch(probe.url, { headers: probe.headers, signal: AbortSignal.timeout(LIVENESS_TIMEOUT_MS) });
        if (resp.ok) {
          // The probe response already carries the bot's own account, so the
          // stored self-mention identity (channel-bot-id.ts) can be validated
          // here for free. A mismatch means the token now belongs to a
          // different bot — the stored id would label mentions of a
          // decommissioned account as "you".
          const stored = channels[name]?.bot_user_id;
          const storedName = channels[name]?.bot_username;
          if (stored != null || storedName != null) {
            const live = extractBotIdentity(name, await resp.json().catch(() => null));
            if (stored != null && live.id && String(stored) !== live.id) {
              return {
                note: `${name}: reachable, but stored bot identity is stale (token belongs to a different bot) — re-run /channel-setup`,
                severity: 'warn',
              };
            }
            // The handle is mutable while the id is not (a Telegram bot can be
            // renamed in BotFather), and Telegram mentions carry only the
            // handle — a stale one silently stops matching self-mentions, and
            // can start matching whoever claimed the freed name.
            if (storedName != null && live.username &&
                String(storedName).toLowerCase() !== live.username.toLowerCase()) {
              return {
                note: `${name}: reachable, but stored bot_username is stale (the bot was renamed) — re-run /channel-setup`,
                severity: 'warn',
              };
            }
          }
          return { note: `${name}: reachable`, severity: null };
        } else if (resp.status === 401 || resp.status === 403) {
          return { note: `${name}: auth rejected (HTTP ${resp.status}): bot token invalid or revoked. Run /hermitd:channel-setup`, severity: 'fail' };
        } else {
          return { note: `${name}: unexpected HTTP ${resp.status}. Try again later, then check the network`, severity: 'warn' };
        }
      } catch (e: any) {
        const reason = e?.name === 'TimeoutError' ? 'timeout' : 'network error';
        return { note: `${name}: unreachable (${reason}). Try again later, then check the network`, severity: 'warn' };
      }
    }));

    let worst: 'ok' | 'warn' | 'fail' = 'ok';
    for (const r of results) {
      if (r.severity === 'fail') worst = 'fail';
      else if (r.severity === 'warn' && worst !== 'fail') worst = 'warn';
    }

    return { id: 'channel-liveness', status: worst, detail: results.map(r => r.note).join('; ') };
  } catch (e: any) {
    return { id: 'channel-liveness', status: 'fail', detail: `check failed: ${e.message}` };
  }
}

/**
 * True when the launch overlay this boot rendered carries `crossSessionInbound:
 * accept`. Absent or unreadable counts as false — the strict reading, since a
 * missing overlay is one the session was never launched with.
 */
function overlayAcceptsInbound(stateDir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(stateDir, 'claude-settings.overlay.json'), 'utf8');
    return JSON.parse(raw)?.crossSessionInbound === 'accept';
  } catch {
    return false;
  }
}

/**
 * The socket the launcher named, or, for a run outside the agent's session (`hermitd doctor`),
 * the one it would have named: the container mount, or an enabled host store's socket.
 */
function connectorSocket(p: DoctorPaths): string | undefined {
  if (process.env.HERMIT_CONNECTOR_SOCKET) return process.env.HERMIT_CONNECTOR_SOCKET;
  if (isContainer()) return fs.existsSync(path.dirname(CONTAINER_SOCKET)) ? CONTAINER_SOCKET : undefined;
  try {
    const store = connectorStore(path.dirname(p.hermitDir));
    return connectorEnabled(store) ? connectorSocketPath(store) : undefined;
  } catch { return undefined; }
}

/** Is the connector's trusted server answering this agent? Asks only its socket for status. */
async function checkConnector(p: DoctorPaths = PATHS, socket = connectorSocket(p), now = Date.now) {
  const id = 'connector';
  if (!socket) return { id, status: 'ok', detail: 'not enabled' };
  const body = await socketStatus(socket, 3000);
  if (!body) return { id, status: 'warn', detail: 'the connector server does not answer; run `hermitd restart` on the host, then `hermitd connector status`' };
  if (body.channel !== 'polling') {
    return { id, status: 'warn', detail: 'server running, channel absent. Check that the connector channel entry has `plugin` and `marketplace` and that the agent was restarted.' };
  }
  if (body.oldest_unanswered_at && now() - Date.parse(body.oldest_unanswered_at) > 600_000) {
    return {
      id, status: 'warn',
      detail: `server running, channel polling, ${body.unanswered} unanswered since ${body.oldest_unanswered_at}. Check the agent's startup notice for channel approval. Possible causes include the Claude Code channel allowlist (\`allowedChannelPlugins\` with \`channelsEnabled\`), organization policy, or a stuck agent.`,
    };
  }
  return { id, status: 'ok', detail: `server running, channel polling, ${body.grants ?? 0} paired` };
}

/**
 * Peer inbox — can the watchdog's socket wake actually reach the resident?
 *
 * The wake is invisible on the wire: `postToSession` reports that bytes were
 * written, never that a turn started, and every way the message dies (a refusing
 * receiver, a bypass hermit holding it behind a dialog nobody answers, a session
 * whose socket went with it) looks identical to success. This check is the only
 * place that path is examined before it is needed.
 *
 * Connect-only, never a post: a post starts a turn, and a diagnostic must not
 * bill the operator for a full-context wake.
 *
 * Never `fail`, by design. Queuing the heartbeat skill for the core mod remains a
 * working fallback for the warns below, so a red line here would overstate a
 * degraded-but-recovering path. The exception is a session that has not begun: the
 * watchdog queues nothing then, and a person has to attach.
 */
async function checkPeerInbox(p: DoctorPaths = PATHS) {
  const { stateDir } = p;
  const id = 'peer-inbox';
  const step = '. Nothing to repair if the agent answers. Otherwise run hermitd restart on the host.';
  try {
    const runtimePath = path.join(stateDir, 'runtime.json');
    if (!fs.existsSync(runtimePath)) return { id, status: 'ok', detail: 'no runtime state' };
    const rt = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));

    // A launch writes null, and it stays null while Claude Code waits on a startup
    // question. A restart would only bring that question back.
    if (rt.session_pid === null) {
      return { id, status: 'warn', detail: "session has not begun yet. Nothing to repair if the agent was just started. Otherwise run hermitd attach on the host and answer what's on screen." };
    }
    // The stamp is written by the resident's own SessionStart hook, so it is
    // absent exactly while no managed session has started since the upgrade.
    if (typeof rt.session_pid !== 'number') {
      return { id, status: 'warn', detail: 'session not registered yet (no session_pid stamp); wedge nudge will type' + step };
    }
    const resident = findResident(rt);
    if (!resident) {
      if (residentInOtherPidNamespace(rt)) return { id, status: 'ok', detail: `pid ${rt.session_pid} is in another pid namespace (sandboxed command), not checked` };
      return { id, status: 'warn', detail: `no live registry entry for pid ${rt.session_pid}; wedge nudge will type` + step };
    }

    const notes: string[] = [];
    // Must be a string, not merely truthy: net.connect() reads a number as a TCP
    // port on localhost, so an unexpected shape in this undocumented file would
    // turn a local-socket probe into a TCP dial.
    const sock = resident.messagingSocketPath;
    const reachable = typeof sock === 'string' && sock ? await socketAccepts(sock) : false;
    if (!reachable) notes.push('inbox socket not accepting connections — wedge nudge will type');

    // A rename means peers address the hermit by a name it no longer answers to;
    // Claude Code renames silently on a collision with a live session.
    if (typeof rt.peer_name === 'string' && rt.peer_name && resident.name !== rt.peer_name) {
      notes.push(`registered as "${resident.name}", not "${rt.peer_name}"`);
    }

    // A bypassPermissions receiver HOLDS an unauthenticated post behind an
    // approval dialog that expires unseen — unless the launch overlay carries
    // `crossSessionInbound: accept`, the only scope that can loosen the key
    // (repo-scope settings are consulted only when they tighten). Reading the
    // overlay is reading the effective answer: boot omits the key there exactly
    // when the operator's own user settings already set one, and an overlay that
    // was never written is one the session was never launched with.
    const read = readConfigOrCovered(id, p);
    if (!('covered' in read) && read.config?.permission_mode === 'bypassPermissions' && !overlayAcceptsInbound(stateDir)) {
      notes.push('bypassPermissions holds peer messages — wedge nudge will type');
    }

    if (notes.length > 0) return { id, status: 'warn', detail: notes.join('; ') + step };
    return { id, status: 'ok', detail: `resident "${resident.name}" registered (${resident.status}), inbox reachable` };
  } catch (e: any) {
    return { id, status: 'warn', detail: `check failed: ${e.message}` };
  }
}

/** Connect to a Unix socket and hang up. Never writes a frame — a write would
 *  start a turn in the receiving session. */
function socketAccepts(socketPath: string, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try { conn.destroy(); } catch {}
      resolve(ok);
    };
    const conn = net.connect(socketPath);
    conn.setTimeout(timeoutMs, () => done(false));
    conn.on('connect', () => done(true));
    conn.on('error', () => done(false));
  });
}

/** A session-scoped load record, not a heartbeat or a watchdog trigger. */
function checkHarnessMod(p: DoctorPaths = PATHS) {
  const id = 'harness-mod';
  const runtime = readRuntimeJson(p.stateDir);
  if (!runtime) return { id, status: 'ok', detail: 'No resident session yet; chat harness mod loads at the first boot.' };
  if (modLoadedForResident(p.hermitDir)) {
    return { id, status: 'ok', detail: 'Core mod loaded for the current resident session: it runs chat harness commands, watchdog compaction and clear, shutdown and update.' };
  }
  return { id, status: 'warn', detail: 'chat harness commands unavailable: no queue-capable core mod has loaded for the current resident session, so chat harness commands, watchdog compaction and clear, the shutdown skill and live update are skipped. Run hermitd restart on the host.' };
}

/** Check launch configuration, without claiming that the running session executed it. */
function checkOverlayHooks(p: DoctorPaths = PATHS) {
  const id = 'overlay-hooks';
  const scope = 'Configuration check only, not observed hook execution.';
  const result = (status: string, detail: string) => ({ id, status, detail: `${detail}${status === 'ok' ? '' : ' Run hermitd restart on the host.'} ${scope}` });
  let overlay: Json;
  try {
    overlay = parseConfigJson(fs.readFileSync(path.join(p.stateDir, 'claude-settings.overlay.json'), 'utf8'), 'claude-settings.overlay.json');
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      // The overlay is written by hermitd-start, so an install that has never booted
      // through it has no overlay and no resident to protect — not applicable rather
      // than broken, the way checkWatchdog reports an opted-out scheduler. runtime.json
      // is the "a boot happened here" marker; once one has, a missing overlay is real.
      if (readRuntimeJson(p.stateDir) === null) {
        return result('ok', 'No launch overlay yet: written at the first `hermitd-start` boot.');
      }
      return result('fail', 'Launch overlay missing after a boot: the resident carries none of the five resident-only hooks.');
    }
    // A malformed overlay is worse than an absent one: Claude Code rejects the
    // --settings file outright, so the resident boots with none of the five gates.
    return result('fail', `Launch overlay unreadable: ${error?.message ?? error}.`);
  }
  if (!isDict(overlay?.hooks)) return result('warn', 'Launch overlay hooks key missing or malformed.');
  for (const [event, entries] of Object.entries(overlayHooks(p.pluginRoot))) {
    for (const expected of entries) {
      const hook = expected.hooks[0];
      const script = hook.args.at(-1)!;
      const flags = hook.args.slice(0, -1);
      // Script identity, not the absolute root: hermitd-start writes the overlay from the
      // root bin/hermitd-run resolved (the marketplace clone), while doctor may run from
      // the session's cache copy. The on-disk check below covers a dead root.
      const suffix = `${path.sep}scripts${path.sep}${path.basename(script)}`;
      const found: string | undefined = (Array.isArray(overlay.hooks[event]) ? overlay.hooks[event] : [])
        .filter((entry: Json) => entry?.matcher === expected.matcher && Array.isArray(entry.hooks))
        .flatMap((entry: Json) => entry.hooks)
        .find((c: Json) => c?.type === hook.type && c.command === hook.command && c.timeout === hook.timeout
          && Array.isArray(c.args) && c.args.length === hook.args.length && flags.every((flag, i) => c.args[i] === flag)
          && typeof c.args.at(-1) === 'string' && path.isAbsolute(c.args.at(-1)) && c.args.at(-1).endsWith(suffix))?.args.at(-1);
      if (!found) {
        return result('warn', `${path.basename(script)} missing or wrong event, matcher, command, timeout or argv (expected ${event}, ${expected.matcher}).`);
      }
      if (!fs.existsSync(found)) return result('warn', `Hook script missing on disk: ${found}.`);
    }
  }
  const files = new Set([claudeStateFile()]);
  const runtime = readRuntimeJson(p.stateDir);
  if (typeof runtime?.config_dir === 'string' && runtime.config_dir && runtime.config_dir !== path.join(os.homedir(), '.claude')) {
    files.add(claudeStateFile(runtime.config_dir));
  }
  for (const file of files) {
    const state = readJson(file);
    for (let project = path.dirname(p.hermitDir); ; project = path.dirname(project)) {
      if (state?.projects?.[project]?.hasTrustDialogAccepted === true) return result('ok', 'Launch overlay hooks complete and workspace trust set.');
      if (path.dirname(project) === project) break;
    }
  }
  return result('warn', 'Workspace trust flag not set for the project or any ancestor directory. Open claude in the project once and accept workspace trust.');
}

/**
 * Voice carrier — has config.voice actually reached the system prompt?
 *
 * A drift check, not an ownership one: `config.voice` is the operator's answer and
 * `apply-settings voice-render` writes it into the settings key (and, for a custom
 * voice, the style file). Both are re-rendered at every boot, so a mismatch means
 * one of two things — the hermit has not restarted since the change, or something
 * outside the hermit took the key. Either way the remedy is the same, and neither
 * is a reason for the hermit to reclaim anything on its own.
 *
 * `voice.style` unset means the hermit does not own the key at all. A style the
 * operator picked in /config is then simply reported, never warned about — that
 * includes the Claude Code built-ins this hermit does not render itself.
 *
 * Resolution spans local, project and user scope rather than reading the hermit's
 * own hatch target: the case worth catching is a hermit whose key sits in committed
 * settings.json while a /config pick in settings.local.json outranks it — where the
 * hermit's own file looks perfectly correct.
 */
function checkVoiceCarrier(p: DoctorPaths = PATHS) {
  const id = 'voice-carrier';
  try {
    const projectRoot = path.dirname(p.hermitDir);
    const config = readSettledConfig(p.hermitDir);
    const want = outputStyleFor(config.voice);
    const override = path.join(p.hermitDir, 'claude-settings.json');
    if (fs.existsSync(override)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(override, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      } catch {
        return { id, status: 'warn', detail: 'claude-settings.json is malformed; the launch override is ignored. Fix or delete .hermit/claude-settings.json' };
      }
    }
    const overlayPath = path.join(p.hermitDir, 'state', 'claude-settings.overlay.json');
    let overlayStyle: string | null = null;
    try {
      const overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8'));
      if (typeof overlay.outputStyle === 'string') overlayStyle = overlay.outputStyle;
    } catch {}
    const { value, source } = want === null
      ? resolvePersistedStyle(projectRoot)
      : { value: overlayStyle, source: 'launch overlay' };

    if (want === null) {
      return {
        id, status: 'ok',
        detail: value === null
          ? 'no voice configured (Claude Code defaults)'
          : `no voice configured; outputStyle "${value}" (${source}) is your own`,
      };
    }

    const remedy = 'restart the agent, or run: /hermitd:hermit-settings voice';
    if (value !== want) {
      return {
        id, status: 'warn',
        detail: `config.voice wants "${want}" but outputStyle is ${value === null ? 'unset' : `"${value}" (${source})`} — ${remedy}`,
      };
    }
    if (want === HERMIT_OUTPUT_STYLE && !voiceFileExists(projectRoot)) {
      return {
        id, status: 'warn',
        detail: `outputStyle is "${HERMIT_OUTPUT_STYLE}" (${source}) but ${VOICE_FILE_REL} is missing — ${remedy}`,
      };
    }
    return {
      id, status: 'ok',
      detail: want === HERMIT_OUTPUT_STYLE
        ? `voice active from ${VOICE_FILE_REL} (${source})`
        : `voice active: "${want}" (${source})`,
    };
  } catch (e: any) {
    return { id, status: 'warn', detail: `check failed: ${e.message}` };
  }
}

const CLASSIFIER_DENIALS_ID = 'classifier-denials';
const CLASSIFIER_DENIALS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CLASSIFIER_DENIALS_DETAIL_MAX = 200;
const CLASSIFIER_DENIALS_TOOL_LIMIT = 3;
const CLASSIFIER_DENIALS_PROG_LIMIT = 3;
// The hook only fires on denials, so the log can never see the successful calls
// between them and Claude Code's documented "3 in a row" fallback is not derivable.
// Time-clustering is the honest substitute, and it is cross-tool because that
// fallback is tool-agnostic — the old per-tool count was an artifact of the dedup
// window being the only counter available, not a modelling choice. 10 minutes is
// calibrated against the incident that motivated the notifier: four denials in
// nine minutes is one cluster of four.
const CLASSIFIER_DENIALS_CLUSTER_MS = 10 * 60 * 1000;
const CLASSIFIER_DENIALS_CLUSTER_FAIL = 3;
// A burst is an incident while it is recent and part of the 7-day trend after that,
// so only a cluster inside this span fails; an older one still warns.
const CLASSIFIER_DENIALS_FAIL_RECENT_MS = 24 * 60 * 60 * 1000;
// Reporting floor. Auto mode suspends every wildcarded interpreter allow rule
// (docs/security.md § Auto-mode Classifier), so the hermit's own script calls
// re-enter the classifier constantly and an occasional stochastic denial is the
// baseline, not an incident. Warning on a single one would pin a busy install to
// a permanent `warn` and put "all checks passed" out of reach, costing more
// signal than the row buys. Below the floor the count still renders, as `ok`.
const CLASSIFIER_DENIALS_WARN_MIN_TOTAL = 3;
const CLASSIFIER_DENIALS_WARN_MIN_CLUSTER = 2;

function formatDenyTool(tool: string, total: number, programs: Record<string, number>): string {
  const entries = Object.entries(programs).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (entries.length === 0) return `${tool} ×${total}`;
  const shown = entries.slice(0, CLASSIFIER_DENIALS_PROG_LIMIT);
  const extra = entries.length - shown.length;
  const prog = shown.map(([n, k]) => `${n} ×${k}`).join(', ');
  return extra > 0 ? `${tool}: ${prog}, +${extra} more` : `${tool}: ${prog}`;
}

/** Most denials falling inside any single CLUSTER_MS span, across all tools. */
function largestDenialCluster(sortedMs: number[]): number {
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < sortedMs.length; hi++) {
    while (sortedMs[hi] - sortedMs[lo] > CLASSIFIER_DENIALS_CLUSTER_MS) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

function checkClassifierDenials(p: DoctorPaths = PATHS) {
  const id = CLASSIFIER_DENIALS_ID;
  // Tool names, shell program names and the terminal remedy are the same content the
  // `PermissionDenied` hook keeps off a client chat, so every return carries the tier
  // and doctor's notice puts the row on its maintainer leg only. Data, not prose: an
  // install that overrides this skill still gets a routable report.
  const tier = 'maintainer' as const;
  try {
    const now = Date.now();
    const read = readDenials(p.hermitDir, now - CLASSIFIER_DENIALS_WINDOW_MS);
    if ('error' in read) {
      return { id, tier, status: 'warn', detail: `check failed: permission-denied-events.jsonl unreadable (${read.error})` };
    }
    // Before the empty-window return, not after: a log whose every line is torn
    // would otherwise report a clean all-ok over a damaged file, which is the
    // exact failure this count exists to prevent.
    const damaged = read.malformed > 0 ? `; ${read.malformed} unreadable row(s)` : '';
    if (read.rows.length === 0) {
      return read.malformed > 0
        ? { id, tier, status: 'warn', detail: `no readable classifier denials in 7d${damaged}. Inspect permission-denied-events.jsonl` }
        : { id, tier, status: 'ok', detail: 'no classifier denials recorded in 7d' };
    }

    const byTool = new Map<string, { total: number; programs: Record<string, number> }>();
    for (const row of read.rows) {
      const entry = byTool.get(row.tool) ?? { total: 0, programs: {} };
      entry.total += 1;
      if (row.prog) entry.programs[row.prog] = (entry.programs[row.prog] ?? 0) + 1;
      byTool.set(row.tool, entry);
    }

    const counted = [...byTool.entries()].map(([tool, e]) => ({ tool, ...e }));
    counted.sort((a, b) => b.total - a.total || a.tool.localeCompare(b.tool));
    const grand = read.rows.length;
    const times = read.rows.map(r => Date.parse(r.ts)).sort((a, b) => a - b);
    const cluster = largestDenialCluster(times);
    const recentCluster = largestDenialCluster(times.filter(t => t >= now - CLASSIFIER_DENIALS_FAIL_RECENT_MS));

    const shown = counted.slice(0, CLASSIFIER_DENIALS_TOOL_LIMIT);
    const extraTools = counted.length - shown.length;
    const parts = shown.map(c => formatDenyTool(c.tool, c.total, c.programs));
    if (extraTools > 0) parts.push(`+${extraTools} more`);

    const status = recentCluster >= CLASSIFIER_DENIALS_CLUSTER_FAIL
      ? 'fail'
      : (grand >= CLASSIFIER_DENIALS_WARN_MIN_TOTAL || cluster >= CLASSIFIER_DENIALS_WARN_MIN_CLUSTER)
        ? 'warn'
        : 'ok';
    // Budget the breakdown, not the whole line: a long MCP tool key or a busy
    // install must not push the cluster count or the fail guidance — the actionable
    // half — past the cap and truncate it away.
    const head = `${grand} denials in 7d — `;
    const tail = `; largest cluster ${cluster} in 10 min`
      + (recentCluster !== cluster ? ` (last 24h: ${recentCluster})` : '')
      + damaged
      // A cluster is not the documented consecutive-denial count (see CLUSTER_MS),
      // so this correlates rather than asserting that the session actually stalled.
      + (status === 'fail'
        ? (damaged ? '; auto mode may prompt' : '; around where auto mode falls back to prompting')
        : '')
      + (status === 'ok' ? '' : '; to allow one: /hermitd:hermit-settings rules');
    const budget = CLASSIFIER_DENIALS_DETAIL_MAX - head.length - tail.length;
    let body = parts.join('; ');
    if (body.length > budget) body = body.slice(0, Math.max(0, budget - 1)) + '…';
    return { id, tier, status, detail: `${head}${body}${tail}` };
  } catch (e: any) {
    return { id, tier, status: 'warn', detail: `check failed: ${e.message}` };
  }
}

/** state/messages.json against config.language and the shipped English: a
 *  non-English agent with no translations, keys an upgrade changed, and operator
 *  overrides that lost a placeholder all send in English until fixed. */
function checkMessageCatalog(p: DoctorPaths = PATHS) {
  const id = 'message-catalog';
  try {
    const language = readSettledConfig(p.hermitDir).language;
    const file = readMessagesFile(p.hermitDir);
    const a = auditMessages(file, language);
    const issues: string[] = [];
    if (!isEnglish(language)) {
      if (!a.live) issues.push(`no ${language} translations (run /hermitd:hermit-settings language)`);
      else {
        const redo = a.stale.length + a.invalid.length + a.missing.length;
        if (redo > 0) issues.push(`${redo} message(s) not translated for the current version (type /hermitd:hermit-evolve in a terminal or the Claude app, or run /hermitd:hermit-settings language)`);
      }
    }
    if (a.invalidOverrides.length > 0) issues.push(`custom wording no longer fits: ${a.invalidOverrides.join(', ')}`);
    if (issues.length > 0) return { id, status: 'warn', detail: issues.join('; ') };
    const parts = [isEnglish(language) ? 'English' : `${a.translated.length} translated`];
    if (a.overridden.length > 0) parts.push(`${a.overridden.length} custom`);
    return { id, status: 'ok', detail: parts.join(', ') };
  } catch (e: any) {
    return { id, status: 'warn', detail: `check failed: ${e.message}` };
  }
}

// ----------------- Orchestration -----------------

// `outbound = false` leaves out the checks that reach a channel, the peer socket, the
// connector or a credential probe, for a caller that must not touch anything outside.
async function runAllChecks(p: DoctorPaths = PATHS, repair = true, outbound = true) {
  // Builder checks (`doctor.checks`) run in every mode that escalates: escalate() drops
  // any id a run leaves out, so skipping them in --gate or --verdict would re-notify.
  // Started first so they overlap the outbound probes; their rows still go last.
  const custom = outbound ? runCustomChecks(p.hermitDir, readConfigOrNull(p.hermitDir) ?? {}) : Promise.resolve([]);
  return [
    checkRuntime(p),
    checkConfig(p),
    checkAccounts(p),
    checkHooks(p),
    checkStateFiles(p, repair),
    checkCost(p),
    checkKeepalive(p),
    checkProposals(p),
    checkDependencies(p),
    checkVersionCurrency(p),
    checkPermissionRules(p),
    checkDockerSecurity(p),
    checkDockerApproval(p),
    checkDockerEnv(p),
    checkReflectLoop(p),
    checkScheduler(p),
    checkWatchdog(p),
    checkLinger(p),
    checkTmux(p),
    checkContextAge(p),
    checkRoutineCost(p),
    checkHeartbeat(p),
    checkRoutineMonitor(p),
    checkRoutinePrecheck(p),
    checkScriptPins(p),
    checkStalePluginPath(p),
    checkRawSize(p),
    ...(outbound ? [checkCredentialExpiry(p)] : []),
    checkChromeAuth(p),
    checkBrowser(p),
    checkTranscription(p),
    checkModelPricingKnown(p),
    checkMemorySize(p),
    checkPassiveChats(p),
    checkChannelSendPath(p),
    checkChatAccess(p),
    ...checkToolGrants(p),
    checkContextScan(p),
    checkVoiceCarrier(p),
    checkMessageCatalog(p),
    checkOverlayHooks(p),
    checkHarnessMod(p),
    checkClassifierDenials(p),
    // Both do outbound I/O behind their own timeouts (channel HTTP calls, the
    // peer socket connect) and share no state, so they run concurrently rather
    // than adding both timeouts to every doctor run. Promise.all preserves
    // order, so the pinned check-id sequence is unchanged.
    ...(outbound ? await Promise.all([checkChannelLiveness(p), checkPeerInbox(p), checkConnector(p), checkBrowserLink(p)]) : []),
    checkBackup(p),
    ...backupFolderRow(p),
  ].map(row => row.detail.startsWith('check failed:')
    ? { ...row, detail: row.detail + '. Run hermitd update on the host. Report it if it persists.' }
    : row).concat(await custom);

}

/**
 * Is the scheduled state backup keeping up?
 *
 * The backup itself is model-free — this check is the only path from a failing
 * backup back into a model turn, so it has to be the one that notices. Threshold
 * is two missed scheduled windows rather than one: a single miss is what a reboot
 * or a busy tick looks like, and waking the operator for that trains them to
 * ignore the check. Never `fail` — a stale backup is not a liveness problem, and
 * doctor's fail tier is for things that stop the hermit working.
 */
function checkBackup(p: DoctorPaths = PATHS) {
  const id = 'backup';
  try {
    const config = readSettledConfig(p.hermitDir) as any;
    const backup = config?.backup ?? {};
    const location = memoryLocation(p.hermitDir);
    // First, because the first new note makes the nightly save replace the saved ones.
    if (location.dir && !hasMemory(location.dir) && hasMemory(path.join(p.hermitDir, 'memory-mirror', 'memory'))) {
      return { id, status: 'warn', detail: `backup: the agent's memory is empty (${location.dir}), but a saved one is in .hermit/memory-mirror/memory/. Put it back before the agent writes new notes: https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#put-the-saved-memory-back` };
    }
    if (backup.enabled !== true) {
      return { id, status: 'ok', detail: 'backup: turned off (backup.enabled)' };
    }

    const status = readJson(path.join(p.hermitDir, 'state', 'backup-status.json')) as any;
    const schedule = readJson(path.join(p.hermitDir, 'state', 'backup-schedule.json')) as any;
    const repo = repoState(path.dirname(p.hermitDir), backup.folder);
    const why = {
      own: '', shared: 'this folder is also a project', inside_project: 'this folder is inside a project\'s repository',
      undecided: 'nobody has said yet whether this folder is only for the agent (backup.folder)',
      no_git: backup.folder === 'agent' ? 'the Git repository is gone; run .hermit/bin/hermitd-run backup adopt' : 'this folder has no Git repository',
    }[repo];
    const notSaved = memoryNotSaved(location);
    const only = why && `, private copy only: ${why} (docs/backup.md)`;
    const memory = notSaved ? `; ${notSaved}` : '';
    // Its first watchdog tick writes the schedule, so without one nothing runs at night here.
    if (!schedule && !status) return { id, status: 'ok', detail: `backup: the nightly run starts with the always-on agent${only}${memory}` };

    const prev2 = secondMostRecentMatch(
      String(backup.schedule ?? ''), typeof config?.timezone === 'string' ? config.timezone : null, new Date(),
    );

    const successMs = status?.last_success_at ? Date.parse(status.last_success_at) : NaN;
    const anchorMs = Date.parse(status?.first_attempt_at ?? schedule?.last_consumed_mark ?? '');
    const pushBroken = repo === 'own' && backup.remote && backup.push === true
      && (status?.push === 'diverged' || (status?.consecutive_push_failures ?? 0) >= 3);

    // A schedule that fires less often than the lookback covers can't be judged
    // on missed windows; report the age and let the push state speak.
    const neverRan = !Number.isFinite(successMs) && !status?.first_attempt_at && schedule?.fired >= 2;
    if (schedule && (prev2 || neverRan) && !pushBroken) {
      const missed = neverRan || (Number.isFinite(successMs)
        ? successMs < prev2!.getTime()
        : !(Number.isFinite(anchorMs) && anchorMs > prev2!.getTime()));
      if (missed) {
        const what = status?.last_result ? `${status.last_result}${status.last_error ? `: ${status.last_error}` : ''}` : 'no run recorded';
        const since = Number.isFinite(successMs) ? `last success ${Math.round((Date.now() - successMs) / 3600000)}h ago` : 'never succeeded';
        return { id, status: 'warn', detail: `backup: two scheduled runs missed; ${since} (${what}). Run .hermit/bin/hermitd-run backup run (docs/backup.md)${memory}` };
      }
    }

    if (pushBroken) {
      const detail = status.push === 'diverged'
        ? `backup: commits are landing locally but the remote has diverged: reconcile manually (docs/backup.md)${memory}`
        : `backup: push failing (${status.consecutive_push_failures}× in a row); ${status.last_push_error ?? 'no detail'}. Run .hermit/bin/hermitd-run backup run (docs/backup.md)${memory}`;
      return { id, status: 'warn', detail };
    }

    if (backup.remote && backup.push === true && repo !== 'own') {
      return { id, status: 'warn', detail: `backup: backup.remote is set but nothing is sent there${only}. Unset backup.remote if that is meant${memory}` };
    }

    if (!Number.isFinite(successMs)) {
      return { id, status: 'ok', detail: `backup: first run pending${only}${memory}` };
    }
    if (status.copy_low_disk) {
      return { id, status: 'warn', detail: `backup: the disk is nearly full, so the private copy holds only the agent's own files and state. Free some space (docs/backup.md)${memory}` };
    }
    if (status.copy_skipped?.length) {
      return { id, status: 'warn', detail: `backup: ${status.copy_skipped.length} path(s) could not be read for the private copy, first ${status.copy_skipped[0]}. No older copy is removed until they can be (docs/backup.md)${memory}` };
    }
    const ageH = (Date.now() - successMs) / 3600000;
    return { id, status: 'ok', detail: `backup: last success ${ageH < 1 ? `${Math.round(ageH * 60)}m` : `${ageH.toFixed(1)}h`} ago${only || `, push ${status.push ?? 'disabled'}`}${status.copy_too_large?.length ? `; ${status.copy_too_large.length} file(s) over 100 MB are not in the private copy, first ${status.copy_too_large[0]}` : ''}${memory}` };
  } catch (e: any) {
    return { id, status: 'fail', detail: `check failed: ${e.message}` };
  }
}

/** One line while `backup.folder` is `shared`, and no row otherwise. Never a warning: it works as before. */
function backupFolderRow(p: DoctorPaths = PATHS) {
  if (readSettledConfig(p.hermitDir).backup.folder !== 'shared') return [];
  return [{ id: 'backup-folder', status: 'ok', detail: SHARED_FOLDER_NOTICE }];
}

// ----------------- Escalation ledger (issue #690) -----------------
//
// Per-finding dedup lives in state/doctor-alerts.json, this script's own file.
// It is NOT in alert-state.json: heartbeat's classifyTick rebuilds alerts{} from
// prevAlerts ∪ firing, so a doctor key parked there ages out after two clean ticks.
//
// Deriving the transition here (rather than in SKILL.md prose, as before) is the
// same correction #594 applied to heartbeat: the model renders and sends, it does
// not decide what is new. `notified` is the two-phase flag from cost-tracker.ts —
// set false on write, flipped true only once the send is confirmed, so a finding
// raised while the channel is down is re-offered on the next run instead of lost.

export interface DoctorEscalation {
  persisted: boolean;
  prior_state_known: boolean;
  new: { id: string; status: string; detail: string; tier?: 'maintainer' }[];
  resolved: string[];
}

const NO_ESCALATION = (prior_state_known: boolean): DoctorEscalation =>
  ({ persisted: false, prior_state_known, new: [], resolved: [] });

// `dir` defaults to the argv-derived hermitDir; tests pass their own so cases
// stay isolated without reloading this module.
function escalate(checks: Json[], nowIso: string, dir: string = PATHS.hermitDir): DoctorEscalation {
  try {
    const ledgerPath = doctorAlertsPath(dir);
    // writeReport creates state/ too, but it runs *after* this — without the mkdir a hermit
    // whose state dir is missing gets persisted:false and the skill suppresses the whole
    // notification, exactly on the broken install where the findings matter most.
    try { fs.mkdirSync(path.dirname(ledgerPath), { recursive: true }); } catch { /* write below reports the failure */ }
    const failing = new Map<string, Json>();
    const grantsUnreadable = checks.some(c => c?.unreadable);
    const unchecked = new Set<string>(checks.flatMap(c => (c?.unchecked ?? []).map((name: string) => DOCTOR_PREFIX + toolGrantId(name))));
    for (const c of checks) {
      if (c?.status === 'warn' || c?.status === 'fail') failing.set(DOCTOR_PREFIX + c.id, c);
    }

    // Classify the prior ledger BEFORE mutating — mutateOwnedAlerts quarantines a
    // corrupt file and rebuilds from empty, which is indistinguishable downstream
    // from a first run and would re-notify every standing finding. `missing` is a
    // genuine first run: an empty ledger is a trustworthy prior (nothing was sent).
    const prior = readAlertState(ledgerPath);
    if (prior.kind === 'ioerror') return NO_ESCALATION(false); // healthy file we couldn't read — touch nothing
    const priorStateKnown = prior.kind !== 'corrupt';

    const pending: DoctorEscalation['new'] = [];
    const resolved: string[] = [];
    const applied = mutateOwnedAlerts(ledgerPath, (alerts) => {
      for (const [key, c] of failing) {
        const prev = alerts[key];
        const message = c.alert_detail ?? c.detail;
        alerts[key] = prev
          ? { ...prev, status: c.status, message, last_seen: nowIso,
              count: (typeof prev.count === 'number' ? prev.count : 0) + 1 }
          : { first_seen: nowIso, last_seen: nowIso, status: c.status, message,
              suppressed: false, notified: false, count: 1 };
        // Anything not yet confirmed delivered is still owed to the operator.
        // `tier` rides along when the check declares one, so the skill can split its
        // notice by audience without re-deriving the tier from the check id.
        if (alerts[key].notified !== true) {
          pending.push({ id: c.id, status: c.status, detail: c.detail, ...(c.tier ? { tier: c.tier } : {}) });
        }
      }
      for (const key of Object.keys(alerts)) {
        if (key.startsWith(DOCTOR_PREFIX) && !failing.has(key) && !unchecked.has(key) && !(grantsUnreadable && key.startsWith(DOCTOR_PREFIX + TOOL_GRANT_PREFIX))) {
          delete alerts[key];
          resolved.push(key.slice(DOCTOR_PREFIX.length));
        }
      }
    });
    if (!applied) return NO_ESCALATION(priorStateKnown);

    // On a rebuilt-from-corrupt ledger the entries were re-seeded above (so the
    // next run dedups normally), but this run stays silent — we cannot know what
    // the lost ledger had already announced.
    return {
      persisted: true,
      prior_state_known: priorStateKnown,
      new: priorStateKnown ? pending : [],
      resolved: priorStateKnown ? resolved : [],
    };
  } catch (e: any) {
    process.stderr.write(`[doctor-check] escalation failed: ${e.message}\n`);
    return NO_ESCALATION(false);
  }
}

// Flip `notified` on findings the caller confirmed reached the operator. Mirrors
// cost-tracker.ts's `--mark-budget-notified` verb. Unknown ids are ignored.
function markNotified(ids: string[], dir: string = PATHS.hermitDir): boolean {
  const ledgerPath = doctorAlertsPath(dir);
  // Only confirm against a ledger we could actually read. mutateOwnedAlerts would happily
  // quarantine a corrupt file, rebuild it empty and report success — dropping the episodes
  // just announced, so the next run reads them as new and re-notifies. Report false instead.
  if (readAlertState(ledgerPath).kind !== 'ok') return false;
  return mutateOwnedAlerts(ledgerPath, (alerts) => {
    for (const id of ids) {
      const entry = alerts[DOCTOR_PREFIX + id];
      if (entry && entry.notified !== true) entry.notified = true;
    }
  });
}

function writeReport(checks: Json[], escalation?: DoctorEscalation, p: DoctorPaths = PATHS) {
  const { stateDir, reportPath } = p;
  try {
    if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true });
    const report = { ts: new Date().toISOString(), checks, ...(escalation ? { escalation } : {}) };
    writeFileAtomic(reportPath, JSON.stringify(report, null, 2) + '\n', 0o600);
    return report;
  } catch (e: any) {
    process.stderr.write(`[doctor-check] write failed: ${e.message}\n`);
    return { ts: new Date().toISOString(), checks, ...(escalation ? { escalation } : {}) };
  }
}

// Install health only. classifier-denials reports how the model has been used, which an
// upgrade neither causes nor fixes, so counting it would break a post-upgrade claim at random.
// A builder's own `custom:` check reports their domain, not the install, so it is left out too.
// `predates` leaves out failures that already existed before an upgrade.
function verdictLine(checks: Json[], predates: (id: string) => boolean = () => false): string {
  const failures = checks
    .filter((check) => check.status === 'fail' && check.id !== CLASSIFIER_DENIALS_ID
      && !String(check.id).startsWith(CUSTOM_CHECK_PREFIX) && !predates(check.id))
    .map((check) => check.id);
  return failures.length === 0 ? 'OK' : `FAIL ${failures.join(', ')}`;
}

export {
  verdictLine,
  checkPassiveChats,
  checkChannelSendPath,
  checkChatAccess,
  checkPermissionRules,
  checkRuntime, checkConfig, checkAccounts, checkHooks, checkStateFiles,
  checkCost, checkProposals, checkDependencies, checkVersionCurrency,
  checkDockerSecurity, checkDockerApproval, checkDockerEnv, checkReflectLoop, checkScheduler,
  checkWatchdog, checkLinger, checkTmux, checkContextAge, checkRoutineCost, checkKeepalive, checkHeartbeat, checkRoutineMonitor,
  checkRoutinePrecheck, checkScriptPins, checkStalePluginPath, checkRawSize, hostDriftRow,
  checkCredentialExpiry, checkChromeAuth, checkBrowser, checkBrowserLink, checkTranscription, checkModelPricingKnown, checkMemorySize, checkContextScan, checkVoiceCarrier, checkMessageCatalog, checkOverlayHooks, checkHarnessMod, upgradeStalled, checkClassifierDenials, checkChannelLiveness, checkPeerInbox, checkConnector, checkBackup,
  satisfiesRange, cidrOverlap,
  // Tests build their own paths for a scratch dir; the CLI runs on the argv-derived default.
  resolvePaths,
  // runAllChecks is async (checkChannelLiveness performs network I/O) — callers must await it.
  runAllChecks, writeReport, escalate, markNotified,
};

if (import.meta.main) {
  try {
    // `doctor-check.ts <dir> --mark-notified <id>…` — confirm delivery of findings
    // the caller already sent, so they stop being re-offered. No checks are run.
    if (process.argv[3] === '--mark-notified') {
      const ok = markNotified(process.argv.slice(4));
      process.stdout.write(JSON.stringify({ marked: ok }) + '\n');
      process.exit(0);
    }
    // `doctor-check.ts <dir> --report-only`: run the local checks and print them, with no
    // repair, no outbound check, no ledger and no saved report.
    if (process.argv[3] === '--report-only') {
      const checks = await runAllChecks(PATHS, false, false);
      writeStdout(JSON.stringify({ ts: new Date().toISOString(), checks }) + '\n');
      process.exit(0);
    }
    // `doctor-check.ts <dir> --tools-missing [<name>…]`: the caller looked up every granted tool, so the saved
    // report gets what it found. The other checks ran a moment ago and are not run again.
    const checks = process.argv[3] === '--tools-missing'
      ? (JSON.parse(fs.readFileSync(PATHS.reportPath, 'utf8')).checks as Json[]).flatMap(c =>
        c.id === 'tool-grants' ? checkToolGrants(PATHS, process.argv.slice(4)) : c.id.startsWith(TOOL_GRANT_PREFIX) ? [] : [c])
      : await runAllChecks(PATHS, process.argv[3] !== '--gate' && process.argv[3] !== '--verdict');
    const escalation = escalate(checks, new Date().toISOString());
    const report = writeReport(checks, escalation);
    if (process.argv[3] === '--gate') {
      // Routine precheck gate (lib/routines/gate.ts runDoctorGate). SKIP only when
      // nothing is owed AND the ledger itself is trustworthy; either failure must
      // wake so the skill's own path for an untrusted ledger (SKILL.md step 5: send
      // nothing, return the findings) still gets to run. The escalation
      // ledger is idempotent across runs (`notified` only flips on a confirmed
      // send), so the skill re-running these checks on a WAKE re-offers the same
      // findings rather than losing them. A granted tool can only be looked up by the
      // model, so a config that names one always wakes it.
      const skip = !checks.some(c => c.unchecked) && escalation.new.length === 0 && escalation.persisted && escalation.prior_state_known;
      process.stdout.write((skip ? 'SKIP' : 'WAKE') + '\n');
      process.exit(0);
    }
    if (process.argv[3] === '--verdict') {
      // `--verdict --since <iso>`: a failure whose ledger entry was first seen before <iso>
      // predates the upgrade. The ledger keeps `first_seen` across warn→fail, so a check that
      // already warned is left out too; an unreadable ledger counts every failure.
      const sinceMs = process.argv[4] === '--since' ? Date.parse(process.argv[5]) : NaN;
      const ledger = Number.isFinite(sinceMs) ? readAlertState(doctorAlertsPath(PATHS.hermitDir)) : null;
      const alerts = ledger?.kind === 'ok' ? ledger.value.alerts : undefined;
      const line = verdictLine(checks, (id) => Date.parse(alerts?.[DOCTOR_PREFIX + id]?.first_seen) < sinceMs);
      process.stdout.write(line + '\n');
      process.exit(line === 'OK' ? 0 : 1);
    }
    // Print the report JSON so skills/tests can capture it without re-reading.
    writeStdout(JSON.stringify(report, null, 2) + '\n');
  } catch (e: any) {
    process.stderr.write(`[doctor-check] fatal: ${e.message}\n`);
  }
  process.exit(0);
}
