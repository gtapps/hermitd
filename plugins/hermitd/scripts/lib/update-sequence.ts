#!/usr/bin/env bun
/**
 * The one `hermitd update` sequence: move the plugin pins, restart the agent once when
 * quiet, run doctor, write the history row. hermit-evolve runs at the agent's next boot.
 * An UpdateTarget adapter says where the agent's commands run and how it bounces:
 * lib/update-target-host.ts for a host tmux resident, lib/update-target-docker.ts
 * for a Docker agent.
 *
 * Usage (from the shell entry points, never a hermitd-run verb):
 *   bun update-sequence.ts host <project-dir> [--dry-run] [--yes] [--no-cc-update]
 *   bun update-sequence.ts docker <project-dir> [--dry-run] [--yes] [--cc-only | --plugins-only]
 *
 * Operator terminal output keeps its `[hermit] ...` line grammar. The process is
 * loaded once at start, so it finishes from the plugin copy it started in even
 * after the pin move installs a new version.
 */

import fs from 'node:fs';
import path from 'node:path';
import { SCOPE_RANK } from './core-pin';
import {
  coreMarketplace, formatCoreCandidate, normalizeExpectedCoreVersion, resolveCoreCandidate,
  type CoreCandidate, type CoreCandidateResolution,
} from './marketplace-catalog';
import { utcISOStamp } from './time';
import { appendEvent, join, mint, parseActor, type Attempt, type ReceiptEvent } from './upgrade-attempt';
import { UPDATE_PROMPT_TIMEOUT_MS } from './terminal-prompt';

export interface RunOptions {
  /** Where stdout goes; 'pipe' captures it. Default 'pipe'. */
  stdout?: 'pipe' | 'inherit' | 'ignore';
  /** Where stderr goes; 'pipe' appends it to the captured output (2>&1). Default 'ignore'. */
  stderr?: 'pipe' | 'inherit' | 'ignore';
  /** Default 'ignore' (</dev/null). */
  stdin?: 'inherit' | 'ignore';
  /** Variables added to this process's environment for the command. */
  env?: Record<string, string>;
}

export interface RunResult {
  code: number;
  out: string;
}

export interface PluginRow {
  id: string;
  scope: string;
  version: string;
}

type PluginStatus = 'failed' | 'updated' | 'blocked' | 'unchanged';

export interface PluginOutcome {
  id: string;
  scope: string;
  before: string;
  after: string;
  status: PluginStatus;
  error?: string;
}

/** What the update did, for the adapter's history fields and summary. */
export interface UpdateOutcome {
  plugins: PluginOutcome[];
  anyOk: boolean;
  restarted: boolean;
  /** A self-run update asked the watchdog to restart the agent once it is quiet. */
  restartRequested: boolean;
  /** `blocked`: a restart would not load the update (the preflight's reason). */
  awaitStatus: 'ready' | 'timeout' | 'blocked';
  awaitReason: string;
}

export type OfflineUpgrade = {
  argv: string[];
  failed(detail: string): void;
  inputsChanged(detail: string): void;
};

export interface PlanCoreInfo {
  candidate: CoreCandidateResolution | null;
  expectedCoreVersion: string | null;
}

export interface UpdateTarget {
  /** History `trigger` and `mode`. */
  readonly trigger: string;
  readonly mode: string;
  /** False when this run leaves the plugins alone. */
  readonly updatesPlugins: boolean;
  /** Update user-scope plugins too, instead of listing them as skipped. */
  readonly includeUserScope: boolean;
  /** Stop with "Nothing to update." when no plugin is listed. */
  readonly needsPlugins: boolean;
  /** Stamp the update marker right after the confirm, before the pins move. */
  readonly markerAtStart: boolean;
  /** Run a command where the agent's plugins live, from the project folder. */
  run(argv: string[], opts?: RunOptions): Promise<RunResult>;
  /** Update Claude Code itself before the plugins, so their checks see the new version. */
  updateClaudeCode?(): Promise<void>;
  /** Gather what the plan shows; `list` is the plugin list, or [] when plugins are left alone. */
  prepare?(list: unknown[]): Promise<void>;
  /** Print the plan header and rows; `skipped` are rows the update leaves alone. */
  printPlan(update: PluginRow[], skipped: PluginRow[], coreInfo?: PlanCoreInfo): void;
  /** Optional lock around marketplace refresh + version check + plugin update. */
  withMarketplaceLock?<T>(marketplace: string, fn: () => Promise<T>, required?: boolean): Promise<T>;
  /** Move one pin; 'held' means the running Claude Code is outside the plugin's range. */
  updatePlugin(row: PluginRow): Promise<'ok' | 'held' | 'failed'>;
  /** The state folder for the doctor report and the history row. */
  stateDir(): string;
  /** Write the update marker; throw when it cannot be written safely. */
  stampMarker(): void;
  clearMarker(): void;
  /** Whether a running agent takes the update now. */
  live(anyOk: boolean): Promise<boolean>;
  /** Say that no running agent took the update, so the pins apply at the next start. */
  printNotLive?(): void;
  /** True when the update runs from the resident's own session. */
  selfRun?(): Promise<boolean>;
  /**
   * Say why a restart would not load the update, as a snake_case reason, or return null.
   * `floor` is core's Claude Code minimum; `held` means a plugin's pin stayed for its range.
   */
  preflight(floor: string, held: boolean): Promise<string | null>;
  /** Work before the restart, such as an image rebuild; the evolve-turn wait follows it. */
  beforeBounce?(coreHeld: boolean): Promise<void>;
  finishHeldCore?(argv: string[]): Promise<boolean>;
  /** Move a held plugin's pin once the newer Claude Code is in place. */
  updateHeld?(row: PluginRow): Promise<boolean>;
  /** Restart the agent once; true when it restarted. Throw UpdateExit to end with that code. */
  bounce(offline?: OfflineUpgrade): Promise<boolean>;
  /** Run doctor on the agent; its exit status is not an error. */
  doctor(args: string[]): Promise<void>;
  /** Adapter fields for the history row. */
  historyFields(o: UpdateOutcome): Promise<Record<string, unknown>>;
  printSummary(o: UpdateOutcome): void;
  /** Make sure the host `hermitd` command points at this install. */
  installHostCli(): Promise<void>;
}

export interface UpdateOptions {
  projectDir: string;
  dryRun: boolean;
  assumeYes: boolean;
  /** Concrete core semver to assert against the refreshed marketplace before moving pins. */
  expectedCoreVersion?: string;
  /** Install SIGINT/SIGTERM/SIGHUP handlers and exit on interrupt (the CLI does; tests do not). */
  handleSignals?: boolean;
  confirmationTimeoutMs?: number;
}

/** Operator terminal lines, written synchronously so they interleave with child output in order. */
export const out = (line = '') => { fs.writeSync(1, line + '\n'); };
export const err = (line: string) => { fs.writeSync(2, line + '\n'); };

/** How long the restart waits for a quiet agent before it goes ahead. */
const QUIET_WAIT_SECS = 120;

/**
 * Ends the update early with this exit code; the marker is still removed. `reason` is the
 * snake_case token a stopped update records in its history row.
 */
export class UpdateExit extends Error {
  constructor(readonly code: number, readonly interrupted = false, readonly reason?: string) { super(`exit ${code}`); }
}

// A signal that arrives while a command runs waits for it to finish, as a shell trap does.
let commandsRunning = 0;
let pendingExit = 0;

/**
 * Run a command from `cwd`. A command killed by the operator's interrupt, or one that
 * ran while the update was signalled, ends the update the same way the shell trap did.
 */
export async function spawnCommand(argv: string[], cwd: string, opts: RunOptions = {}): Promise<RunResult> {
  const stdout = opts.stdout ?? 'pipe';
  const stderr = opts.stderr ?? 'ignore';
  let proc;
  try {
    // A piped stderr joins the captured stdout (2>&1).
    proc = Bun.spawn({ cmd: argv, cwd, stdin: opts.stdin ?? 'ignore', stdout, stderr, ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}) });
  } catch {
    return { code: 127, out: '' };
  }
  commandsRunning++;
  let o: string, e: string, code: number;
  try {
    [o, e] = await Promise.all([
      stdout === 'pipe' ? new Response(proc.stdout as ReadableStream).text() : '',
      stderr === 'pipe' ? new Response(proc.stderr as ReadableStream).text() : '',
    ]);
    code = await proc.exited;
  } finally { commandsRunning--; }
  if (proc.signalCode === 'SIGINT') throw new UpdateExit(130, true);
  if (proc.signalCode === 'SIGTERM') throw new UpdateExit(143, true);
  if (pendingExit) throw new UpdateExit(pendingExit, true);
  return { code, out: o + e };
}

/** Enabled plugins of this project, split into rows to update and rows to skip, core first. */
export function classifyPlugins(list: unknown, projectDir: string, includeUserScope = false): { update: PluginRow[]; skipped: PluginRow[] } {
  const update: PluginRow[] = [];
  const skipped: PluginRow[] = [];
  const isCore = (r: PluginRow) => (r.id.startsWith('hermitd@') ? 0 : 1);
  for (const p of Array.isArray(list) ? list : []) {
    if (p?.enabled !== true || !p.id) continue;
    const row = { id: String(p.id), scope: String(p.scope ?? ''), version: String(p.version ?? '') };
    if ((p.scope === 'project' || p.scope === 'local') && p.projectPath === projectDir) update.push(row);
    else if (p.scope === 'user') (includeUserScope ? update : skipped).push(row);
  }
  update.sort((a, b) => isCore(a) - isCore(b));
  skipped.sort((a, b) => isCore(a) - isCore(b));
  return { update, skipped };
}

/** The installed core's directory: the enabled core install closest to this project. */
export function coreInstallPath(list: unknown, projectDir: string): string {
  const core = (Array.isArray(list) ? list : [])
    .filter(p => p?.enabled === true && String(p.id).startsWith('hermitd@') && p.installPath
      && (p.scope === 'user' || p.projectPath === projectDir))
    .sort((a, b) => (SCOPE_RANK[a.scope] ?? 3) - (SCOPE_RANK[b.scope] ?? 3))[0];
  return core ? String(core.installPath) : '';
}

/** id<TAB>scope -> joined error codes, for plugins the CLI reports errors on. */
export function pluginErrors(list: unknown, projectDir: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const p of Array.isArray(list) ? list : []) {
    if (!p?.id) continue;
    const inProj = (p.scope === 'project' || p.scope === 'local') && p.projectPath === projectDir;
    if (!inProj && p.scope !== 'user') continue;
    if (!Array.isArray(p.errors) || p.errors.length === 0) continue;
    const errs = p.errors.map((e: any) => typeof e === 'string' ? e : (e.code || e.message || JSON.stringify(e))).join(';');
    m.set(p.id + '\t' + (p.scope ?? ''), errs);
  }
  return m;
}

/** The first core row's version, as listed. */
export function coreVersion(rows: PluginRow[]): string {
  return rows.find(r => r.id.startsWith('hermitd@'))?.version ?? '';
}

/** Per-plugin outcome rows, keyed by id and scope so duplicate ids keep their own pins. */
export function pluginOutcomes(before: PluginRow[], after: PluginRow[], failed: Set<string>, errors: Map<string, string>): PluginOutcome[] {
  const afterBy = new Map(after.map(r => [r.id + '\t' + r.scope, r]));
  const seen = new Set<string>();
  const rows: PluginOutcome[] = [];
  for (const { id, scope, version } of before) {
    const key = id + '\t' + scope;
    if (seen.has(key)) continue;
    seen.add(key);
    const afterVer = afterBy.get(key)?.version ?? version;
    const error = errors.get(key);
    let status: PluginStatus;
    if (failed.has(key)) status = 'failed';
    else if (afterVer !== version) status = 'updated';
    else status = error ? 'blocked' : 'unchanged';
    rows.push({ id, scope, before: version, after: afterVer, status, ...(error ? { error } : {}) });
  }
  return rows;
}

/** Format the core candidate lines for both host and Docker update plans. */
export function printCoreCandidateLines(coreInfo?: PlanCoreInfo): void {
  if (!coreInfo) return;
  const { candidate, expectedCoreVersion } = coreInfo;
  if (candidate?.ok) {
    out(`  Core candidate (local catalog): ${formatCoreCandidate(candidate.candidate)}`);
  } else if (candidate && !candidate.ok) {
    out(`  Core candidate (local catalog): unavailable (${candidate.reason}: ${candidate.detail})`);
  }
  if (expectedCoreVersion) {
    if (candidate?.ok && candidate.candidate.version === expectedCoreVersion) {
      out(`  Expected core version: v${expectedCoreVersion} (matches local catalog; apply will refresh and re-assert)`);
    } else if (candidate?.ok) {
      out(`  Expected core version: v${expectedCoreVersion} (local catalog currently has v${candidate.candidate.version}; apply will refresh and assert)`);
    } else if (!candidate) {
      out(`  Expected core version: v${expectedCoreVersion} (core plugin is not in this update's plugin set; apply will stop before moving pins)`);
    } else {
      out(`  Expected core version: v${expectedCoreVersion} (apply will refresh and assert before moving pins)`);
    }
  }
}

/** The plugin lines of the update summary. */
export function printPluginLines(plugins: PluginOutcome[]): void {
  out('  Plugins:');
  for (const p of plugins) {
    const tag = p.status === 'failed' ? ' (FAILED: run manually)'
      : p.status === 'updated' ? ''
      : p.error ? ` (blocked — ${p.error})` : ' (unchanged)';
    out(`    ${p.id} (scope ${p.scope}): v${p.before} -> v${p.after}${tag}`);
  }
}

/** Append one JSON line without following a symlink at the log path. */
export function appendHistory(logFile: string, entry: object): void {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(logFile, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe_update_log');
    fs.appendFileSync(fd, JSON.stringify(entry) + '\n');
  } finally { fs.closeSync(fd); }
}

/** The doctor run's verdict, read from the report it wrote inside the run's time window. */
function doctorResult(stateDir: string, start: number, end: number): { status: string; issues?: { id: string; status: string }[] } {
  try {
    const report = JSON.parse(fs.readFileSync(path.join(stateDir, 'doctor-report.json'), 'utf8'));
    const ts = Date.parse(report.ts);
    if (ts >= start && ts <= end && Array.isArray(report.checks)) {
      return { status: 'ran', issues: report.checks.filter((c: any) => c.status !== 'ok').map(({ id, status }: any) => ({ id, status })) };
    }
  } catch {}
  return { status: 'error' };
}

export async function runUpdate(target: UpdateTarget, opts: UpdateOptions): Promise<number> {
  const { projectDir } = opts;
  const dir = path.join(projectDir, '.hermit');
  let attempt: Attempt | null = null;
  // The booting agent can hold the upgrade lock; a missed receipt row must not abort the update.
  const record = (event: ReceiptEvent['event'], fields: Record<string, unknown> = {}) => {
    if (!attempt) return;
    try { appendEvent(dir, attempt.attempt_id, event, fields); }
    catch (error) { err(`[hermit] Warning: could not record the upgrade ${event} event: ${(error as Error).message}`); }
  };
  const fail = (stage: string, reason: string, detail: unknown = null) => record('failed', { stage, reason, detail });
  let markerOwned = false;
  // Before the restart an interrupt tells the operator to rerun; after it, it just exits.
  let interruptMessage = false;

  const removeMarker = () => { if (markerOwned) target.clearMarker(); };
  // The signal handler and a command killed by the same signal can both report it; say it once.
  let interrupted = false;
  const noteInterrupt = () => {
    if (!interrupted && interruptMessage) err('[hermit] Update interrupted before the restart; rerun `hermitd update` to finish.');
    interrupted = true;
  };
  pendingExit = 0;
  const onSignal = (code: number) => () => {
    if (commandsRunning > 0) { pendingExit = code; return; }
    try { fail('update', 'interrupted', { exit_code: code }); } catch {}
    noteInterrupt();
    removeMarker();
    process.exit(code);
  };
  const onSigint = onSignal(130);
  const onSigterm = onSignal(143);
  // A closed terminal has nowhere to print; the marker still goes, as the shell's EXIT trap did.
  const onSighup = onSignal(129);
  if (opts.handleSignals) {
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    process.on('SIGHUP', onSighup);
    process.on('exit', removeMarker);
  }

  const run = (argv: string[], o?: RunOptions) => target.run(argv, o);
  const listPlugins = async (): Promise<unknown[]> => {
    const r = await run(['claude', 'plugin', 'list', '--json']);
    try {
      const list = JSON.parse(r.out);
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  };
  // The first stamp must land; a restamp around a wait is best effort, as in the shell.
  const stampMarker = (required: boolean) => {
    markerOwned = true;
    try { target.stampMarker(); } catch {
      if (!required) return;
      err('[hermit] Could not safely write the update marker.');
      throw new UpdateExit(1, false, 'marker_failed');
    }
  };

  // What the history row records, also for an update that stops partway.
  let rows: PluginRow[] = [];
  let anyOk = false;
  const failed = new Set<string>();
  let rowsAfter: PluginRow[] = [];
  let errorsAfter = new Map<string, string>();
  let pinsVerified = false;
  let restarted = false;
  let historyWritten = false;
  const expectedCoreVersion = opts.expectedCoreVersion ? normalizeExpectedCoreVersion(opts.expectedCoreVersion) : null;
  if (opts.expectedCoreVersion && !expectedCoreVersion) {
    err(`[hermit] Invalid --expected-core-version '${opts.expectedCoreVersion}' (expected semver like 1.4.61).`);
    return 2;
  }
  let resolvedCore = null as CoreCandidate | null;
  type GuardBlock = {
    reason: 'expected_core_version_mismatch' | 'core_catalog_unreadable';
    detail: string;
    marketplace: string | null;
    resolvedVersion: string | null;
    ref: string | null;
    revision: string | null;
  };
  let guardBlock = null as GuardBlock | null;
  const coreVersionHistoryFields = () => ({
    ...(expectedCoreVersion ? { expected_core_version: expectedCoreVersion } : {}),
    ...(guardBlock ? {
      resolved_core_version: guardBlock.resolvedVersion,
      marketplace_ref: guardBlock.ref,
      marketplace_revision: guardBlock.revision,
    } : resolvedCore ? {
      resolved_core_version: resolvedCore.version,
      marketplace_ref: resolvedCore.ref,
      marketplace_revision: resolvedCore.revision,
    } : {}),
  });
  const blockCoreGuard = (
    reason: 'expected_core_version_mismatch' | 'core_catalog_unreadable',
    detail: string,
    meta: { marketplace?: string | null; resolvedVersion?: string | null; ref?: string | null; revision?: string | null } = {},
  ): never => {
    guardBlock = {
      reason,
      detail,
      marketplace: meta.marketplace ?? null,
      resolvedVersion: meta.resolvedVersion ?? null,
      ref: meta.ref ?? null,
      revision: meta.revision ?? null,
    };
    err(`[hermit] ${detail}`);
    throw new UpdateExit(1, false, reason);
  };
  // One row per run, success or stop; a failed write only warns.
  const writeHistory = (row: (stateDir: string) => object) => {
    if (historyWritten) return;
    historyWritten = true;
    try {
      const stateDir = target.stateDir();
      appendHistory(path.join(stateDir, 'update-history.jsonl'), { ...row(stateDir), attempt_id: attempt?.attempt_id ?? null });
    } catch {
      err('[hermit] Warning: could not write update log');
    }
  };

  try {
    const listBefore = target.updatesPlugins ? await listPlugins() : [];
    await target.prepare?.(listBefore);
    let skipped: PluginRow[];
    ({ update: rows, skipped } = classifyPlugins(listBefore, projectDir, target.includeUserScope));
    const coreMp = target.updatesPlugins ? coreMarketplace(rows) : null;
    const planCandidate = coreMp ? await resolveCoreCandidate(run, coreMp) : null;
    target.printPlan(rows, skipped, { candidate: planCandidate, expectedCoreVersion });

    if (opts.dryRun) { out('[hermit] --dry-run: no changes made.'); return 0; }
    if (expectedCoreVersion && !target.updatesPlugins) {
      err('[hermit] --expected-core-version cannot be combined with a mode that does not update plugins.');
      return 2;
    }
    if ((target.needsPlugins || target.mode === 'plugins-only') && rows.length === 0) {
      out('[hermit] Nothing to update.');
      return 0;
    }
    const id = process.env.HERMIT_UPGRADE_ATTEMPT;
    if (id) {
      attempt = join(dir, id);
      if (!attempt) throw new UpdateExit(1, false, 'unknown_attempt');
    } else {
      const actor = parseActor(process.env.HERMIT_UPGRADE_ACTOR ?? (process.stdin.isTTY ? 'operator:terminal' : 'cli'));
      attempt = mint(dir, {
        source: 'update', requested_by: actor ?? undefined,
        targets: rows.map(row => ({ plugin: row.id.split('@')[0], from: row.version, to: row.version })),
      });
    }
    // Known from the plan: stop before asking to continue or updating Claude Code.
    if (expectedCoreVersion && rows.length > 0 && !coreMp) {
      blockCoreGuard(
        'core_catalog_unreadable',
        `Expected core version v${expectedCoreVersion}, but core plugin 'hermitd' is not in this update's plugin set; stopping before any plugin pin moves.`,
      );
    }
    if (!opts.assumeYes) {
      const ans = await askLine('Continue? [y/N] ', opts.confirmationTimeoutMs ?? UPDATE_PROMPT_TIMEOUT_MS);
      if (ans === undefined || (ans !== null && !/^(y|yes)$/i.test(ans.trim()))) {
        record('cancelled', { reason: ans === undefined ? 'confirmation_timeout' : 'declined' });
        out('[hermit] Aborted.');
        return 0;
      }
      // End of input with no newline fails, as `read` under `set -e` did.
      if (ans === null) {
        record('cancelled', { reason: 'declined' });
        return 1;
      }
    }
    if (!attempt.stages.confirmed) record('stage', { stage: 'confirmed', state: 'updating' });
    if (target.markerAtStart) {
      stampMarker(true);
      interruptMessage = true;
    }

    await target.updateClaudeCode?.();

    const held: PluginRow[] = [];
    let listAfter: unknown[] = [];
    const readPinsAfter = async () => {
      // The pin moves at update time, before any reload, so this read is reliable.
      listAfter = await listPlugins();
      rowsAfter = classifyPlugins(listAfter, projectDir, target.includeUserScope).update;
      errorsAfter = pluginErrors(listAfter, projectDir);
      // A failed or unparseable list reads as empty, which verifies nothing.
      pinsVerified = rowsAfter.length > 0;
      if (pinsVerified) {
        const effective = [...rowsAfter].sort((a, b) => SCOPE_RANK[b.scope] - SCOPE_RANK[a.scope]);
        const installed = Object.fromEntries(effective.map(row => [row.id.split('@')[0], row.version]));
        record('stage', { stage: 'pins_moved', state: 'updating', installed });
      }
    };

    if (rows.length > 0) {
      const runPluginPhase = async () => {
        // `claude plugin update` moves the pin against the local catalog cache and does not
        // fetch, so each backing marketplace is refreshed first.
        out('[hermit] Refreshing plugin marketplaces...');
        for (const mp of new Set(rows.map(r => r.id.split('@')[1]).filter(Boolean))) {
          const r = await run(['claude', 'plugin', 'marketplace', 'update', mp], { stdout: 'inherit' });
          if (r.code !== 0) {
            if (expectedCoreVersion && mp === coreMp) {
              blockCoreGuard(
                'core_catalog_unreadable',
                `Expected core version v${expectedCoreVersion}, but refreshing marketplace '${mp}' failed (exit ${r.code}); stopping before any plugin pin moves.`,
                { marketplace: mp },
              );
            }
            err(`[hermit] Warning: could not refresh marketplace ${mp} — updates may resolve against a stale catalog`);
          }
        }
        if (coreMp) {
          const resolution = await resolveCoreCandidate(run, coreMp);
          if (resolution.ok) {
            resolvedCore = resolution.candidate;
            if (expectedCoreVersion && resolution.candidate.version !== expectedCoreVersion) {
              blockCoreGuard(
                'expected_core_version_mismatch',
                `Expected core version v${expectedCoreVersion}, but ${formatCoreCandidate(resolution.candidate)} resolved; stopping before any plugin pin moves.`,
                {
                  marketplace: coreMp,
                  resolvedVersion: resolution.candidate.version,
                  ref: resolution.candidate.ref,
                  revision: resolution.candidate.revision,
                },
              );
            }
          } else if (expectedCoreVersion) {
            blockCoreGuard(
              'core_catalog_unreadable',
              `Expected core version v${expectedCoreVersion}, but core catalog for '${coreMp}' could not be read (${resolution.reason}: ${resolution.detail}); stopping before any plugin pin moves.`,
              {
                marketplace: coreMp,
                ref: resolution.ref ?? null,
                revision: resolution.revision ?? null,
              },
            );
          }
        }
        // Core first, so siblings re-resolve against the new core in the same pass.
        for (const row of rows) {
          out(`[hermit] Updating ${row.id} (scope ${row.scope})...`);
          const result = await target.updatePlugin(row);
          if (result === 'failed') failed.add(row.id + '\t' + row.scope);
          else {
            anyOk = true;
            if (result === 'held') held.push(row);
          }
        }
      };
      if (coreMp && target.withMarketplaceLock) {
        try {
          await target.withMarketplaceLock(coreMp, runPluginPhase, Boolean(expectedCoreVersion));
        } catch (error) {
          if (error instanceof UpdateExit) throw error;
          if (expectedCoreVersion) {
            blockCoreGuard(
              'core_catalog_unreadable',
              `Expected core version v${expectedCoreVersion}, but ${(error as Error).message}; stopping before any plugin pin moves.`,
              { marketplace: coreMp },
            );
          }
          throw error;
        }
      } else {
        await runPluginPhase();
      }
      await readPinsAfter();
      const coreWasHeld = held.some(row => row.id.startsWith('hermitd@'));
      // An unreadable pin list verifies nothing, so it blocks too.
      if (expectedCoreVersion && !coreWasHeld && coreVersion(rowsAfter) !== expectedCoreVersion) {
        blockCoreGuard(
          'expected_core_version_mismatch',
          coreVersion(rowsAfter)
            ? `Expected core version v${expectedCoreVersion}, but the core pin is v${coreVersion(rowsAfter)} after the update; stopping before restart.`
            : `Expected core version v${expectedCoreVersion}, but the core pin could not be read back after the update; stopping before restart.`,
          {
            marketplace: coreMp,
            resolvedVersion: coreVersion(rowsAfter) || null,
            ref: resolvedCore?.ref ?? null,
            revision: resolvedCore?.revision ?? null,
          },
        );
      }
      if (coreVersion(rowsAfter) && coreVersion(rowsAfter) !== coreVersion(rows)) await syncPermissions();
    }

    let restartRequested = false;
    let selfRun = false;
    let awaitStatus = 'ready' as UpdateOutcome['awaitStatus'];
    let awaitReason = '';

    if (await target.live(anyOk)) {
      selfRun = await target.selfRun?.() ?? false;
      if (!target.markerAtStart) {
        // Also clears a marker an earlier run left, as the shell's EXIT trap did.
        markerOwned = true;
        if (!selfRun) {
          stampMarker(true);
          interruptMessage = true;
        }
      }
      await applyLive();
    } else {
      target.printNotLive?.();
      if (!anyOk && failed.size > 0) fail('pins', 'plugin_update_failed', [...failed]);
    }

    // Remove the update deferral before checking the resulting health.
    removeMarker();
    markerOwned = false;
    let doctorStart = 0;
    let doctorEnd = 0;
    if (!selfRun) {
      doctorStart = Math.floor(Date.now() / 1000) * 1000;
      // Report only when the update was blocked; --fix would queue an evolve the agent cannot run.
      await target.doctor(awaitStatus === 'blocked' ? ['doctor'] : ['doctor', '--fix']);
      doctorEnd = (Math.floor(Date.now() / 1000) + 1) * 1000;
    }

    const outcome: UpdateOutcome = {
      plugins: pluginOutcomes(rows, rowsAfter, failed, errorsAfter),
      anyOk, restarted, restartRequested, awaitStatus, awaitReason,
    };
    const fields = await target.historyFields(outcome);
    // A stop after this point (a signal during the CLI install) adds no second row.
    writeHistory(stateDir => {
      const doctor = selfRun ? { status: 'skipped', reason: 'self_run' } : doctorResult(stateDir, doctorStart, doctorEnd);
      if (doctor.status === 'error') err('[hermit] doctor check could not run; run `hermitd doctor`');
      return {
        doctor,
        ts: utcISOStamp(),
        trigger: target.trigger,
        mode: target.mode,
        plugins: outcome.plugins,
        ...coreVersionHistoryFields(),
        ...(selfRun ? { restart_requested: restartRequested } : {}),
        ...fields,
      };
    });

    target.printSummary(outcome);
    await target.installHostCli();
    return 0;

    async function syncPermissions(): Promise<void> {
      // Applied inside this operator-run command, so hermit-evolve never writes it through the classifier.
      const install = coreInstallPath(listAfter, projectDir);
      const r = install ? await run(['bun', `${install}/scripts/update-permissions.ts`], { stderr: 'pipe' }) : null;
      if (!r || r.code !== 0) {
        err(`[hermit] Warning: permission list not applied (${r?.out || 'core install not found'}); hermit-evolve reports the command to run.`);
        return;
      }
      // Captured stderr follows stdout, so the result is the last line that parses.
      for (const line of r.out.trim().split('\n').reverse()) {
        let summary: unknown;
        try { summary = JSON.parse(line).summary; } catch { continue; }
        if (summary) out('[hermit] Permission list: ' + summary);
        break;
      }
    }

    async function applyLive(): Promise<void> {
      if (target.mode === 'plugins-only' || target.mode === 'cc-only') {
        record('deploy_pending', { reason: target.mode === 'plugins-only' ? 'plugins_only' : 'cc_only', detail: null });
      }
      if (anyOk) {
        const blocked = await target.preflight(await coreCcFloor(), held.length > 0);
        if (blocked) {
          awaitStatus = 'blocked';
          awaitReason = blocked;
          record('blocked', {
            reason: blocked === 'cc_below_floor' ? 'claude_code_below_floor' : 'plan_error',
            detail: blocked,
          });
          return;
        }
      }

      // The updated plugins load at the restart and hermit-evolve runs at boot. A reload into the
      // running session could drop a core that needs a newer Claude Code, leaving nothing to run evolve.
      if (selfRun) {
        out("[hermit] Run from the resident's own session: the restart waits until this turn ends and the agent is quiet.");
        const r = await run(['.hermit/bin/hermitd-run', 'request-restart', '.hermit', '--when-quiet']);
        restartRequested = r.out.includes('"status":"requested"');
        if (restartRequested) {
          record('stage', { stage: 'restarting', state: 'restarting' });
          out('[hermit] A restart follows once the agent is quiet; hermit-evolve runs at boot.');
        } else {
          fail('restart', 'restart_request_failed');
          err('[hermit] Warning: the restart was not requested; restart the agent when it is idle.');
        }
        return;
      }

      const preBuild = !!target.beforeBounce && target.mode !== 'cc-only' && target.mode !== 'plugins-only' && !held.length;
      if (preBuild) {
        if (!await awaitUpgrade()) return;
        const install = coreInstallPath(listAfter, projectDir);
        if (install && attempt) {
          const pass = await run(['bun', `${install}/scripts/upgrade-run.ts`, '--attempt', attempt.attempt_id, '--context', 'pre-build']);
          if (pass.code !== 0) throw new UpdateExit(pass.code, false, 'pre_build_failed');
        }
      }
      const coreHeld = held.some(row => row.id.startsWith('hermitd@'));
      let offlineAllowed = true;
      if (target.beforeBounce) {
        await target.beforeBounce(coreHeld);
        if (held.length > 0 && target.updateHeld) {
          const coreBefore = coreVersion(rowsAfter);
          await updateHeld(target.updateHeld.bind(target));
          if (coreHeld && expectedCoreVersion && coreVersion(rowsAfter) !== expectedCoreVersion) {
            const currentResolved: CoreCandidate | null = resolvedCore;
            blockCoreGuard(
              'expected_core_version_mismatch',
              coreVersion(rowsAfter)
                ? `Expected core version v${expectedCoreVersion}, but the held core pin is v${coreVersion(rowsAfter)} on the rebuilt image; stopping before restart.`
                : `Expected core version v${expectedCoreVersion}, but the held core pin could not be read back on the rebuilt image; stopping before restart.`,
              {
                marketplace: coreMp,
                resolvedVersion: coreVersion(rowsAfter) || null,
                ref: currentResolved?.ref ?? null,
                revision: currentResolved?.revision ?? null,
              },
            );
          }
          if (coreHeld) {
            const install = coreInstallPath(listAfter, projectDir);
            if (!install || !coreVersion(rowsAfter) || coreVersion(rowsAfter) === coreBefore) {
              offlineAllowed = false;
              record('deploy_pending', { reason: 'core_held', detail: 'The core pin did not move on the rebuilt image' });
            } else if (target.finishHeldCore && attempt) {
              const approved = await target.finishHeldCore(['bun', `${install}/scripts/upgrade-run.ts`, '--attempt', attempt.attempt_id, '--context', 'pre-build']);
              if (!approved) {
                record('blocked', { reason: 'approval_required', detail: 'Using the first image and its approved inputs' });
                record('deploy_pending', { reason: 'approval_required', detail: null });
              }
            }
          }
        }
      }
      // A hermit-evolve turn still running, typed or left from an earlier upgrade, ends first.
      if (!preBuild && !await awaitUpgrade()) return;
      await awaitQuiet();
      // The marker defers the agent's own restarts during the update; the boot after this one runs evolve.
      removeMarker();
      markerOwned = false;
      interruptMessage = false;
      const install = coreInstallPath(listAfter, projectDir);
      const offline: OfflineUpgrade | undefined = offlineAllowed && attempt && install && target.mode !== 'cc-only' && target.mode !== 'plugins-only' ? {
        argv: ['bun', `${install}/scripts/upgrade-run.ts`, '--attempt', attempt.attempt_id, '--context', 'offline'],
        failed: detail => fail('offline', 'offline_upgrade_failed', { detail }),
        inputsChanged: detail => record('deploy_pending', { reason: 'inputs_changed_after_build', detail }),
      } : undefined;
      restarted = await target.bounce(offline);
      if (restarted) record('stage', { stage: 'restarted', state: 'restarting' });
      else fail('restart', 'restart_failed');
      // No plugin moved, so no evolve runs at boot to close the attempt.
      if (restarted && target.mode === 'cc-only') record('no_work', { reason: 'cc_only' });
    }

    // The rebuilt image's Claude Code meets the held plugins' ranges, so their pins move now.
    async function updateHeld(update: (row: PluginRow) => Promise<boolean>): Promise<void> {
      const coreBefore = coreVersion(rowsAfter);
      for (const row of held) {
        out(`[hermit] Updating ${row.id} (scope ${row.scope}) on the rebuilt image...`);
        if (!await update(row)) {
          failed.add(row.id + '\t' + row.scope);
          err(`[hermit] Warning: update failed for ${row.id}; rerun \`hermitd update\` after the restart.`);
        }
      }
      await readPinsAfter();
      if (coreVersion(rowsAfter) && coreVersion(rowsAfter) !== coreBefore) await syncPermissions();
    }

    async function coreCcFloor(): Promise<string> {
      const install = coreInstallPath(listAfter, projectDir);
      if (!install) return '';
      const r = await run(['cat', `${install}/.claude-plugin/plugin.json`]);
      try {
        const m = JSON.parse(r.out).engines?.['claude-code'];
        return typeof m === 'string' ? m.replace(/^>=\s*/, '') : '';
      } catch { return ''; }
    }

    async function awaitUpgrade(): Promise<boolean> {
      // Restamp around each wait so the watchdog's one-hour deferral spans the whole update.
      stampMarker(false);
      const r = await run(['.hermit/bin/hermitd-watchdog', 'await-upgrade']);
      stampMarker(false);
      let reply: { status?: unknown; reason?: unknown } = {};
      if (r.code === 0) { try { reply = JSON.parse(r.out); } catch {} }
      if (reply.status === 'ready') return true;
      if (reply.status === 'timeout' && typeof reply.reason === 'string') {
        err(`[hermit] Update wait timed out: ${reply.reason}; rerun \`hermitd update\`.`);
        awaitStatus = 'timeout';
        awaitReason = reply.reason;
        fail('await_upgrade', reply.reason);
        return false;
      }
      err('[hermit] Note: await-upgrade unavailable or invalid output; proceeding without its guard.');
      return true;
    }

    /** A short wait for the agent's normal quiet boundary; the restart follows either way. */
    async function awaitQuiet(): Promise<void> {
      const r = await run(['.hermit/bin/hermitd-watchdog', 'await-quiet', String(QUIET_WAIT_SECS)]);
      let reply: { status?: unknown; reason?: unknown } = {};
      try { reply = JSON.parse(r.out); } catch {}
      if (reply.status === 'timeout') out(`[hermit] The agent is still busy (${reply.reason}); restarting now, and the conversation resumes.`);
    }
  } catch (e) {
    if (!(e instanceof UpdateExit)) {
      try { fail('update', 'unexpected_failure', (e as Error).message); } catch {}
      throw e;
    }
    if (e.interrupted) noteInterrupt();
    const reason = e.reason ?? (e.interrupted ? 'interrupted' : 'update_stopped');
    const activeBlock: GuardBlock | null = guardBlock;
    if (reason === 'approval_failed') record('blocked', { reason: 'approval_required', detail: reason });
    else if (reason === 'expected_core_version_mismatch' || reason === 'core_catalog_unreadable') {
      record('blocked', {
        reason,
        detail: activeBlock?.detail ?? reason,
        ...coreVersionHistoryFields(),
      });
    } else fail('update', reason, { exit_code: e.code });
    // A stop after a plugin update ran (or a core version guard block) still leaves a row. It
    // records only what this run saw and starts no subprocess, which could stop again or reach a
    // container that is down. A stop inside the plugin loop lists every plugin as unchanged, with
    // pins_verified false. Not covered: a --cc-only build failure (no plugin update ran) and a
    // signal exit outside a command.
    if (anyOk || guardBlock) {
      writeHistory(() => ({
        doctor: { status: 'skipped', reason: guardBlock ? 'blocked' : 'stopped' },
        ts: utcISOStamp(),
        trigger: target.trigger,
        mode: target.mode,
        plugins: pluginOutcomes(rows, rowsAfter, failed, errorsAfter),
        ...coreVersionHistoryFields(),
        pins_verified: pinsVerified,
        restarted,
        await: { status: guardBlock ? 'blocked' : 'stopped', reason: e.reason ?? (e.interrupted ? 'interrupted' : null) },
      }));
    }
    removeMarker();
    return e.code;
  } finally {
    if (opts.handleSignals) {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.off('SIGHUP', onSighup);
    }
  }
}

/**
 * One line from stdin, or null at end of input before a newline. The prompt shows only on
 * a terminal, as `read -p` does, and the read leaves the event loop free so Ctrl-C at the
 * prompt reaches the SIGINT handler.
 */
async function askLine(prompt: string, timeoutMs: number): Promise<string | null | undefined> {
  if (process.stdin.isTTY) fs.writeSync(2, prompt);
  const stdin = process.stdin;
  return new Promise(resolve => {
    let buf = '';
    const done = (line: string | null | undefined) => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onEnd);
      stdin.pause();
      resolve(line);
    };
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const i = buf.indexOf('\n');
      if (i >= 0) done(buf.slice(0, i));
    };
    const onEnd = () => done(null);
    const timer = setTimeout(() => done(undefined), timeoutMs);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onEnd);
  });
}

if (import.meta.main) {
  const [kind, projectDir, ...flags] = process.argv.slice(2);
  const usage = '[hermit] Usage: update-sequence.ts <host|docker> <project-dir> [--dry-run] [--yes] [--expected-core-version <ver>] [--no-cc-update | --cc-only | --plugins-only]';
  if ((kind !== 'host' && kind !== 'docker') || !projectDir) {
    err(usage);
    process.exit(2);
  }
  let dryRun = false;
  let assumeYes = false;
  let noCcUpdate = false;
  let ccOnly = false;
  let pluginsOnly = false;
  let expectedCoreVersion: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f === '--dry-run') dryRun = true;
    else if (f === '--yes' || f === '-y') assumeYes = true;
    else if (f === '--no-cc-update') noCcUpdate = true;
    else if (f === '--cc-only') ccOnly = true;
    else if (f === '--plugins-only') pluginsOnly = true;
    else if (f === '--expected-core-version') {
      const val = flags[++i];
      if (!val || val.startsWith('-')) { err(usage); process.exit(2); }
      expectedCoreVersion = val;
    } else if (f.startsWith('--expected-core-version=')) {
      const val = f.slice('--expected-core-version='.length);
      if (!val) { err(usage); process.exit(2); }
      expectedCoreVersion = val;
    } else {
      err(`[hermit] Unknown flag: ${f}`);
      err(usage);
      process.exit(2);
    }
  }
  if (expectedCoreVersion) {
    const normalized = normalizeExpectedCoreVersion(expectedCoreVersion);
    if (!normalized) {
      err(`[hermit] Invalid --expected-core-version '${expectedCoreVersion}' (expected semver like 1.4.61).`);
      process.exit(2);
    }
    expectedCoreVersion = normalized;
    if (kind === 'docker' && ccOnly) {
      err('[hermit] --expected-core-version cannot be combined with --cc-only.');
      process.exit(2);
    }
  }
  const target = kind === 'host'
    ? (await import('./update-target-host')).hostTarget(projectDir, { ccUpdate: !noCcUpdate })
    : (await import('./update-target-docker')).dockerTarget(projectDir, { ccOnly, pluginsOnly });
  const code = await runUpdate(target, {
    projectDir,
    dryRun,
    assumeYes,
    expectedCoreVersion,
    handleSignals: true,
  });
  process.exit(code);
}
