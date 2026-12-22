/**
 * apply-settings.ts — additive, non-weakening settings.json helper for hatch/docker-setup.
 *
 * Usage: bun apply-settings.ts <target-file> <op> [args...]
 *
 * Operations:
 *   permissions-plan         Print {"missing":[],"obsolete":[],"obsolete_deny":[]} for the
 *                            target — read-only, writes nothing. `missing` is the sealed
 *                            HERMIT_ALLOW entries the target lacks; `obsolete` is the sealed
 *                            HERMIT_OBSOLETE entries it still carries in permissions.allow;
 *                            `obsolete_deny` the sealed HERMIT_OBSOLETE_DENY entries it still
 *                            carries in permissions.deny. Callers (hatch, hermit-evolve) show
 *                            this diff.
 *   permissions-sync         Apply that plan: add every missing HERMIT_ALLOW entry, remove
 *                            only entries listed in HERMIT_OBSOLETE (allow) and
 *                            HERMIT_OBSOLETE_DENY (deny). On stamped installs, also removes
 *                            those retired entries from the other settings file, adding nothing.
 *                            Prints the applied plan with other_file only when that file changed.
 *                            Operator-authored entries are structurally untouchable — removal
 *                            is filtered by the sealed registries, never by shape or heuristic.
 *   artifact-allow           Merge just ["Artifact"] into permissions.allow and print OK — kept
 *                            as its own op (not folded into `permissions-sync`) so declining the
 *                            Artifact publish-authorization ask never touches hook permissions.
 *   artifact-revoke          Remove exactly "Artifact" from permissions.allow; absent is a no-op.
 *   voice-render             Render config.json's `voice` block into what Claude Code
 *                            reads: the `outputStyle` key here, plus (style "custom")
 *                            .claude/output-styles/hermit-voice.md from voice.prose,
 *                            verbatim. Target must be settings.local.json. Prints
 *                            {"status":"applied","style":"<style>"}, or
 *                            {"status":"skipped","reason":"unset"} and writes nothing
 *                            when voice.style is unset — which is how an operator's own
 *                            /config pick stays theirs. Takes no arguments: the operator's
 *                            answer travels in config.json, written and audited by
 *                            settings-edit, never as caller text. Deliberately NOT in
 *                            SEALED_SETTINGS_OPS.
 *   deny <standard|hardened|ask-only|ask-stamp>
 *                            Seed native permissions from state-templates/deny-patterns.json.
 *                            `standard` merges `deny` into permissions.deny and `ask` into
 *                            permissions.ask (purely additive, removes nothing) and prints
 *                            {"added":[...]}, the ask entries it added.
 *                            `hardened` merges both arrays into permissions.deny and prints OK.
 *                            `ask-only` merges ask (printing {"added":[...]}) when the target
 *                            already carries ≥1 seeded deny entry; otherwise prints
 *                            {"status":"skipped","reason":"not_seeded"} and writes nothing.
 *                            Offered ask entries are remembered in state/ask-offered.json;
 *                            deleted entries stay deleted. `ask-stamp` records the current
 *                            seed on seeded installs without rewriting settings, printing OK.
 *   deny-add <rule>...       Append each exact string to permissions.deny if absent. Creates the
 *                            file and section if missing. Rewrites nothing when every rule is
 *                            already present. Prints {"added": true|false} (true if any was added).
 *   fable-off [asked]        Keep a Pro agent off Fable, which needs paid usage credits there: set
 *                            availableModels to ["opus","sonnet","haiku"] in settings.local.json.
 *                            Prints {"status":"applied"}, or {"status":"skipped","reason":...} and
 *                            writes nothing when a settings file cannot be read (settings_unreadable),
 *                            any of the agent's scopes already has a list (list_exists), Fable is configured anywhere
 *                            (fable_configured), this agent was given the list before (decided_before),
 *                            the plan is another one (not_pro), or it is unknown, the agent has a setup
 *                            token, or the signs of its account disagree (all three plan_unreadable).
 *                            `operator_note` is the line to pass on to the operator, in their language.
 *                            It comes with already_off too (the list is the one this op wrote), so an
 *                            upgrade's verify, or its rerun after an interruption, still says it.
 *                            `asked`: the operator asked for it, so the plan and an earlier removal
 *                            do not matter; a list or a Fable choice of theirs still does.
 *   fable-on                 Remove that list again, only while it is exactly the one above. Prints
 *                            {"status":"applied"}, {"status":"skipped","reason":"not_set"} or
 *                            {"status":"refused","reason":"operator_list"}; `still_limited_by` names
 *                            the other settings files that hold a list.
 *   channel-env <CH> <dir>   Set env.<CH>_STATE_DIR and strip any stale env.*_BOT_TOKEN
 *
 * Rules:
 * - Never removes existing keys or array entries — except channel-env, which strips
 *   any *_BOT_TOKEN from the env block (tokens must live only in .env, never settings),
 *   permissions-sync, which removes only entries named in the sealed HERMIT_OBSOLETE /
 *   HERMIT_OBSOLETE_DENY registries below (rules this plugin itself seeded and has
 *   since retired), including the other settings file on stamped installs,
 *   voice-render, which replaces outputStyle by design (config.json owns that key),
 *   and fable-on, which removes only the exact list fable-off writes.
 * - Permission sets are read from state-templates — callers cannot inject arbitrary JSON.
 * - Safe to call under AGENT_HOOK_PROFILE=strict: writes via fs, not the Edit/Write tools.
 * - A failure prints {"error":"<token>[:detail]"} on stdout and exits 1.
 */

import fs from 'node:fs';
import path from 'node:path';
import { auditConfigChange, readHistory } from './lib/config-audit';
import { readSettledConfig } from './lib/config-read';
import { channelStateDirKey } from './lib/channel-config';
import { VOICE_FILE_REL, outputStyleFor } from './lib/voice';
import { writeFileAtomic } from './lib/md-write';
import { SEALED_SETTINGS_OPS, TERMINAL_ONLY_SETTINGS_OPS } from './lib/settings/automode-entries';
import { readSeedPatterns } from './lib/settings/seed-patterns';
import { MODELS_WITHOUT_FABLE, readModelChoices, onAgentAccount, readPlan } from './lib/settings/fable-access';
import { emitJson, exitError, printJson } from './lib/cli';
import { readTargetState, settingsFile } from './lib/domain-hatch/target';
import { isContainer, managedFloorApplies } from './lib/container';

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dir, '..');

// Fixed allow-list — sealed here; cannot be extended by callers. This array is the
// single source of truth: hatch and hermit-evolve reach it through permissions-plan /
// permissions-sync rather than restating it, so there is nothing to keep in sync.
const HERMIT_ALLOW = [
  'Bash(git diff:*)',
  'Bash(git status:*)',
  'Bash(git log:*)',
  'Bash(bun */scripts/cost-tracker.ts*)',
  'Bash(bun */scripts/heartbeat.ts precheck*)',
  'Bash(bun */scripts/reflect-precheck.ts*)',
  // Verb-scoped: `observe` is the only thing this script does. No space before the
  // trailing `*` — CC 2.1.246 warns at startup on a fully-literal argument following
  // a wildcard-containing one (e.g. `observe *`), so this mirrors the other
  // verb-pinned `bun */scripts/…` entries below (`tz-shift*`, `precheck*`, etc).
  // `observations.ts` still hard-rejects any verb it does not own, so `observe*`
  // matching a hypothetical `observeXYZ` reaches a script that refuses it — the
  // grant is not actually widened by dropping the space. Replaces the old
  // append-metrics.ts entry, which granted "write any JSON to any path".
  'Bash(bun */scripts/observations.ts observe*)',
  // `graduate` is reflect's step-3b read of the ledger; it writes nothing. Like every
  // wildcarded entry here it clears the permission engine in the other modes and is
  // suspended under auto mode (docs/security.md § Auto-mode Classifier) — the literal
  // hermitd-run grants below are not the remedy for that, they exist for a different
  // reason (routes with no pre-resolved path; reflect's call site resolves its own).
  'Bash(bun */scripts/observations.ts graduate*)',
  'Bash(bun */scripts/observations.ts patterns*)',
  'Bash(bun */scripts/proposal.ts*)',
  'Bash(bun */scripts/generate-summary.ts*)',
  'Bash(bun */scripts/update-reflection-state.ts*)',
  'Bash(bun */scripts/transcript-digest.ts*)',
  'Bash(bun */scripts/dream.ts*)',
  'Bash(bun */scripts/setup-token-mint.ts*)',
  'Bash(bun */scripts/routines.ts tz-shift*)',
  // Monitor evaluates its subprocess command against command permissions.
  // Keep this grant pinned to the one shipped monitor script.
  'Bash(bash */scripts/routine-monitor.sh *)',
  'Bash(bun */scripts/evolve-plan.ts*)',
  'Bash(bun */scripts/evolve-finalize.ts*)',
  'Bash(.hermit/bin/hermitd-run upgrade-run --attempt *)',
  'Bash(.hermit/bin/hermitd-run upgrade-attempt mint *)',
  'Bash(.hermit/bin/hermitd-run upgrade-attempt event *)',
  'Bash(.hermit/bin/hermitd-run upgrade-attempt note *)',
  'Bash(.hermit/bin/hermitd-run upgrade-attempt defer *)',
  'Bash(.hermit/bin/hermitd-run upgrade-attempt finding *)',
  'Bash(.hermit/bin/hermitd-run upgrade-attempt show *)',
  'Bash(.hermit/bin/hermitd-run upgrade-attempt summary *)',
  'Bash(.hermit/bin/hermitd-run upgrade-attempt verdict *)',
  'Bash(.hermit/bin/hermitd-run evolve-steps run *)',
  'Bash(.hermit/bin/hermitd-run evolve-steps next *)',
  'Bash(.hermit/bin/hermitd-run evolve-steps record *)',
  'Bash(.hermit/bin/hermitd-run evolve-steps resume *)',
  'Bash(.hermit/bin/hermitd-run evolve-steps status *)',
  'Bash(.hermit/bin/hermitd-run state-tmp-sweep .hermit)',
  'Bash(.hermit/bin/hermitd-run state-tmp-sweep .hermit --check)',
  // The only sanctioned config.json writer an unattended run reaches by hand:
  // hermit-evolve's step 2b migrations and its language write go
  // through it, and the strict profile hook-blocks the Edit/Write route they
  // used to take. Without a grant those writes hit the permission engine in a
  // session that has no AskUserQuestion to recover with.
  'Bash(bun */scripts/settings-edit.ts*)',
  // hermit-evolve's unattended retranslation of reworded script notices.
  'Bash(bun */scripts/messages.ts*)',
  'Bash(bun */scripts/manifest-seed.ts*)',
  'Bash(bun */scripts/apply-settings.ts*)',
  'Bash(bun */scripts/channel-log.ts*)',
  'Bash(bun */scripts/channel-send.ts*)',
  // The binding store's only writer. channel-responder, watch and SessionStart all
  // reach for it on an ordinary inbound message, with no operator present to answer
  // a prompt; the script validates its own key and verbs and pins its state dir
  // because thread-open reads the bot token.
  'Bash(bun */scripts/conversation.ts*)',
  'Bash(bun */scripts/role-review.ts*)',
  'Bash(bun */scripts/task.ts*)',
  'Bash(bun */scripts/duties.ts*)',
  'Bash(bun */scripts/brief-digest.ts*)',
  'Bash(bun */scripts/task-report.ts*)',
  'Bash(bun */scripts/channel-access.ts*)',
  'Bash(bun */scripts/routines.ts precheck*)',
  'Bash(bun */scripts/routines.ts finish*)',
  'Bash(bun */scripts/routines.ts health*)',
  // The arming and tick verbs the daily anchor, `hermit-routines load` and
  // `heartbeat run/start` call on every wake. Per-verb like the entries above:
  // the dispatcher's own verb whitelist is the real gate, these only keep a
  // deterministic call out of the permission engine.
  'Bash(bun */scripts/routines.ts arm*)',
  'Bash(bun */scripts/heartbeat.ts tick*)',
  'Bash(bun */scripts/heartbeat.ts ack-queue*)',
  'Bash(bun */scripts/heartbeat.ts start-check*)',
  'Bash(bun */scripts/heartbeat.ts start-commit*)',
  'Bash(bun */scripts/heartbeat.ts stop*)',
  // The stop and restore questions the run handler asks; each sends one notice through channel-send.
  'Bash(bun */scripts/heartbeat.ts ask*)',
  // Domain brainstorm skills reach core's shared scripts through the project-resident
  // bin/hermitd-run (their own ${CLAUDE_PLUGIN_ROOT} can't reach core's versioned
  // cache dir). Pinned to the one verb they need, not a bare
  // `hermitd-run proposal *` — that would also hand them create, patch,
  // routine, i.e. arbitrary state-dir writes. The
  // space before * is a word boundary: `proposal metrics *` does not match a
  // `metrics…`-prefixed verb.
  'Bash(.hermit/bin/hermitd-run trust-workspace check *)',
  'Bash(bun */scripts/trust-workspace.ts check*)',
  // `block` and `close` are the two commands the waiting-task annotation hands
  // the resident, so they are sealed beside note: the annotation
  // reaches the model with no resolvable plugin root, and its `bun
  // */scripts/task.ts*` twin is suspended under auto mode.
  'Bash(.hermit/bin/hermitd-run task note *)',
  'Bash(.hermit/bin/hermitd-run task report *)',
  'Bash(.hermit/bin/hermitd-run task block *)',
  'Bash(.hermit/bin/hermitd-run task close *)',
  'Bash(.hermit/bin/hermitd-run task answer *)',
  'Bash(.hermit/bin/hermitd-run task cancel *)',
  'Bash(.hermit/bin/hermitd-run task decide *)',
  // Role-proposal replies arrive on ordinary chat turns, sealed for the same
  // reason; snapshot and commit stay with the routine's own script path.
  'Bash(.hermit/bin/hermitd-run role-review .hermit get *)',
  'Bash(.hermit/bin/hermitd-run role-review .hermit resolve *)',
  'Bash(.hermit/bin/hermitd-run proposal metrics *)',
  // The shared domain-hatch protocol, pinned per verb for the same reason:
  // `domain-hatch *` would hand every caller `ensure-target`
  // (which writes to core state) when most of a
  // hatch run only needs to read `preflight`.
  'Bash(.hermit/bin/hermitd-run domain-hatch preflight *)',
  'Bash(.hermit/bin/hermitd-run domain-hatch ensure-target *)',
  // The two routes above exist because a domain plugin can't resolve core's
  // path. The ones below exist for a different reason: they are the routes the
  // model reaches for with no pre-resolved path of its own: channel-send and
  // observations during a turn. Their
  // `bun */scripts/*.ts*` twins above are wildcarded-interpreter rules, which
  // auto mode suspends (docs/security.md § Auto-mode Classifier) — so on the
  // fleet's default permission mode the model was left deriving a versioned
  // plugin-cache path by hand, and the shortenings it improvised (an env-var
  // prefix) draw classifier denials AND fall outside every prefix-match rule.
  //
  // `channel-send` is granted without a verb pin because it has modes
  // (--notice/--tier), not verbs. That is only safe because channel-send.ts now
  // pins its own state dir: the grant confers exactly what the existing
  // `Bash(bun */scripts/channel-send.ts*)` entry already confers, and no more.
  // Dream's state root is pinned by the script; literal routes also work in auto mode.
  'Bash(.hermit/bin/hermitd-run dream export *)',
  'Bash(.hermit/bin/hermitd-run dream finish *)',
  'Bash(.hermit/bin/hermitd-run dream undo *)',
  'Bash(.hermit/bin/hermitd-run channel-send *)',
  'Bash(.hermit/bin/hermitd-run transcribe *)',
  'Bash(.hermit/bin/hermitd-run brief-digest .hermit *)',
  'Bash(.hermit/bin/hermitd-run health-snapshot *)',
  'Bash(.hermit/bin/hermitd-run observations observe *)',
  'Bash(.hermit/bin/hermitd-run cloud-session lookup *)',
  // The later skill's bookkeeping verbs. `add` and `check` are deliberately
  // absent: `check` runs a shell command stored days earlier, and a grant
  // would let it run with no gate looking at it; both stay with the prompt or
  // the classifier.
  'Bash(.hermit/bin/hermitd-run later list *)',
  'Bash(.hermit/bin/hermitd-run later cancel *)',
  'Bash(.hermit/bin/hermitd-run later verdict *)',
  'Bash(.hermit/bin/hermitd-run later deliver *)',
  'Bash(.hermit/bin/hermitd-run later due *)',
  // Backup's read-and-snapshot verbs. `setup` is deliberately absent: it writes
  // backup.remote through a settings-edit subprocess the settings gate never sees
  // on the model's own command line, so a pre-approved `backup setup --remote …`
  // would skip the native prompt that key raises. It stays terminal-only.
  //
  // `run` does commit and push, which the hardened profile's `git push origin
  // main*` / `*--no-verify*` denies would refuse as typed Bash. The boundary holds
  // anyway: the argv is fixed, the destination is the ask-listed backup.remote
  // and nothing else, the refspec is the current branch, and neither --force nor
  // --no-verify is reachable. It is a sanctioned push path, not a way around one.
  'Bash(bun */scripts/backup.ts run*)',
  'Bash(bun */scripts/backup.ts status*)',
  'Bash(.hermit/bin/hermitd-run backup run*)',
  'Bash(.hermit/bin/hermitd-run backup status*)',
  'Bash(bun */scripts/memory-dir.ts*)',
  'Bash(.hermit/bin/hermitd-run memory-dir*)',
  'Bash(.hermit/bin/hermitd-run import-scan*)',
  "Bash(bash -c 'AGENT_DIR=\".hermit\"*)",
  'Edit(.hermit/**)',
  // The hermit reading its own installed plugin tree (docs/, skills/, reference.md,
  // state-templates/), which unattended paths like hermit-evolve depend on. `//` anchors
  // at the filesystem root (a bare or single-slash pattern anchors at the settings file's
  // own directory instead and matches nothing); the mid-pattern `**` covers both install
  // trees, the marketplace clone and the version cache; `hermitd` sits in the
  // plugin slot so a fork's differently-named marketplace does not orphan the grant.
  // Full rationale, including Windows/WSL portability and non-default config dirs:
  // docs/security.md.
  'Read(//**/.claude/plugins/**/hermitd/**)',
];

// Entries this plugin itself shipped in an earlier version and has since retired.
// permissions-sync removes these from an operator's settings; nothing else is ever
// removed, so an operator's own rules cannot be caught by a shape or prefix match.
// Append here in the same change that deletes a permissioned script, or that respells
// an entry still in HERMIT_ALLOW — this registry is what makes a deletion or a respelling
// reach already-hatched hermits.
const HERMIT_OBSOLETE = [
  'Bash(bun */scripts/docker-bun-pin.ts*)',
  'Bash(bun */scripts/apply-reflection-actions.ts*)',
  'Bash(.hermit/bin/hermitd-run domain-hatch sync-block *)',
  // Only the house brief called these; it no longer reads tasks or micro-proposals.
  'Bash(.hermit/bin/hermitd-run task list *)',
  'Bash(.hermit/bin/hermitd-run proposal micro *)',
  'Bash(python3:*)',
  'Bash(node:*)',
  'Bash(bun */scripts/run-with-profile.ts*)',
  'Bash(bun */scripts/suggest-compact.ts*)',
  'Bash(bun */scripts/next-prop-id.ts*)',
  // Retired with the script: an arbitrary-path, arbitrary-JSON writer is a wider
  // grant than any caller needed. Replaced by `observations.ts observe *` above and
  // by proposal.ts's existing grant, which now covers the `event` verb.
  'Bash(bun */scripts/append-metrics.ts*)',
  // Proposal satellites absorbed into proposal.ts verbs — the scripts are gone,
  // so these grants now name nothing.
  'Bash(bun */scripts/resolve-prop.ts*)',
  'Bash(bun */scripts/record-gate.ts*)',
  'Bash(bun */scripts/queue-micro-proposal.ts*)',
  'Bash(bun */scripts/micro-proposal.ts*)',
  'Bash(bun */scripts/proposals-index.ts*)',
  // Heartbeat/routine scripts absorbed into heartbeat.ts and routines.ts verbs.
  'Bash(bun */scripts/heartbeat-precheck.ts*)',
  'Bash(bun */scripts/routine-precheck.ts*)',
  'Bash(bun */scripts/cron-registry.ts*)',
  // The standalone registry verb; `routines.ts arm` owns registration planning.
  'Bash(bun */scripts/routines.ts cron-registry*)',
  'Bash(bun */scripts/cron-tz-shift.ts*)',
  // Superseded by the no-space form above — CC 2.1.246 warns at startup on this shape
  // (fully-literal `observe` argument following the `*/scripts/…` wildcard).
  'Bash(bun */scripts/observations.ts observe *)',
  // Retired Remote Control verbs.
  'Bash(.hermit/bin/hermitd-run rc-server start)',
  'Bash(.hermit/bin/hermitd-run rc-server stop)',
  'Bash(.hermit/bin/hermitd-run rc-server status)',
  'Bash(.hermit/bin/hermitd-run rc-server gc)',
];

// The deny half of the same registry. Same rule: only entries this plugin itself
// seeded (via the `deny` op) and has since retired, matched as exact strings, so an
// operator's own deny rules cannot be caught. These three were unanchored credential
// word globs — trivially bypassable, and they blocked ordinary work (a grep, a commit
// message). This is what reaches the copy `deny` wrote into already-hatched hermits'
// settings. Not extended with the five legacy hardened extras: those are still
// legitimate Hardened seeds, and sync would re-strip them every run.
const HERMIT_OBSOLETE_DENY = [
  'Bash(*> *.hermit/RESIDENT.md*)',
  'Bash(*>.hermit/RESIDENT.md*)',
  'Edit(*.hermit/RESIDENT.md)',
  'Bash(*API_KEY*)',
  'Bash(*SECRET*)',
  'Bash(*TOKEN*)',
  // Respelled, not dropped: the single-slash form anchored at the settings file's own
  // directory and so matched nothing outside the project. The `//`-anchored replacement
  // lives in state-templates/deny-patterns.json; this entry is what strips the dead one
  // from already-hatched hermits on the next permissions-sync.
  'Edit(*/.claude/plugins/marketplaces/*)',
  // Its `Write` twin, seeded alongside it before Edit rules were known to cover every
  // file-editing tool. Older installs still carry it, CC warns at boot on `Write(path)`
  // rules, and retiring the `Edit` spelling above leaves nothing else that would clear
  // it, so it goes in the same pass.
  'Write(*/.claude/plugins/marketplaces/*)',
];

type Json = any;

function readJson(filePath: string): Json {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

// Strict read for the operator's target settings file: an existing-but-malformed
// file must abort, never fall through to {} — otherwise the additive merge below
// would overwrite the whole file with only hermit's subset, silently discarding
// the operator's settings.
function readTargetJson(filePath: string): Json {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err: any) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return exitError('invalid_json');
  }
}

function writeJson(filePath: string, data: Json): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

// Merges entries into permissions.<key>, deduping against what's already there,
// and returns the entries newly added (absent before) — the `allow` op prints
// these so hermit-evolve's Step 8 report can list what it granted, and the
// `deny` op's seeding paths print them as `added`.
function mergePermissionKey(settings: Json, key: 'allow' | 'deny' | 'ask', entries: string[]): string[] {
  settings.permissions ??= {};
  settings.permissions[key] ??= [];
  const existing = new Set<string>(settings.permissions[key]);
  const added: string[] = [];
  for (const e of entries) {
    if (!existing.has(e)) { settings.permissions[key].push(e); added.push(e); }
  }
  return added;
}

function mergeAllow(settings: Json, entries: string[]): string[] {
  return mergePermissionKey(settings, 'allow', entries);
}

interface PermissionsPlan {
  missing: string[];
  obsolete: string[];
  obsolete_deny: string[];
}

// Read-only diff of the target against the three sealed registries above.
function planPermissions(settings: Json): PermissionsPlan {
  const allow: string[] = Array.isArray(settings?.permissions?.allow) ? settings.permissions.allow : [];
  const existing = new Set<string>(allow);
  const deny: string[] = Array.isArray(settings?.permissions?.deny) ? settings.permissions.deny : [];
  const existingDeny = new Set<string>(deny);
  return {
    missing: HERMIT_ALLOW.filter((e) => !existing.has(e)),
    obsolete: HERMIT_OBSOLETE.filter((e) => existing.has(e)),
    obsolete_deny: HERMIT_OBSOLETE_DENY.filter((e) => existingDeny.has(e)),
  };
}

// Seed deny rules neither project settings file carries. The generated image enforces the
// whole seed list through its managed floor after the next rebuild, so this forecasts which
// never-allowed rules the operator has not seen before. Empty outside a container built
// from a generated Dockerfile, and when `docker.security.managed_ceiling` is false.
function missingFloorDeny(target: string): string[] {
  const claudeDir = path.dirname(target);
  const projectRoot = path.dirname(claudeDir);
  if (!isContainer() || !managedFloorApplies(projectRoot, readSettledConfig(path.join(projectRoot, '.hermit')))) return [];
  const carried = new Set(['settings.local.json', 'settings.json'].flatMap((name) => {
    const deny = readJson(path.join(claudeDir, name))?.permissions?.deny;
    return Array.isArray(deny) ? deny : [];
  }));
  return readSeedPatterns(PLUGIN_ROOT).deny.filter((rule) => !carried.has(rule));
}

// Removes exactly the entries handed in from `permissions.<key>` — always a literal
// shipped in this file: HERMIT_OBSOLETE for allow, HERMIT_OBSOLETE_DENY for deny, and
// `Artifact` for artifact-revoke. That is what makes an operator's own rules
// structurally safe: removal is by exact string from a shipped list, never by shape
// or prefix.
function removePermissions(settings: Json, key: 'allow' | 'deny', entries: string[]): void {
  if (entries.length === 0 || !Array.isArray(settings?.permissions?.[key])) return;
  const drop = new Set(entries);
  settings.permissions[key] = settings.permissions[key].filter((e: string) => !drop.has(e));
}

function mergeDeny(settings: Json, entries: string[]): void {
  mergePermissionKey(settings, 'deny', entries);
}

function mergeAsk(settings: Json, entries: string[]): string[] {
  return mergePermissionKey(settings, 'ask', entries);
}

const [, , targetFile, op, ...rest] = process.argv;

if (!targetFile || !op) exitError();

const resolvedTarget = path.resolve(targetFile);
const hatchTarget = ['permissions-plan', 'permissions-sync', 'deny', 'deny-add'].includes(op)
  ? readTargetState(path.resolve(path.dirname(resolvedTarget), '..', '.hermit'), { core_scope: null, target: 'local' }).target
  : null;
if (hatchTarget && path.basename(resolvedTarget) === settingsFile(hatchTarget === 'local' ? 'committed' : 'local')) {
  printJson({ status: 'refused', reason: 'not_hatch_target', settings_file: `.claude/${settingsFile(hatchTarget)}` });
  process.exit(0);
}

const fableOp = op === 'fable-off' || op === 'fable-on';
if (fableOp && path.basename(resolvedTarget) !== 'settings.local.json') exitError('not_settings_local');
const project = path.dirname(path.dirname(resolvedTarget));
const relative = (file: string) => file.startsWith(project + path.sep) ? path.relative(project, file) : file;
const modelChoices = fableOp ? readModelChoices(project) : null;
// fable-off runs as an upgrade step, where a non-zero exit would stop the upgrade.
if (op === 'fable-off' && modelChoices!.unreadable.length) {
  const files = modelChoices!.unreadable.map(relative);
  printJson({
    status: 'skipped', reason: 'settings_unreadable', files,
    operator_note: `The agent could not check whether to stay off Fable, because it could not read ${files.join(', ')}. Once that is fixed, if the agent runs on a Pro plan, ask it to stay off Fable, which needs paid usage credits there.`,
  });
  process.exit(0);
}

const settings = readTargetJson(targetFile);
// Snapshot before the ops below mutate in place — the audit ledger records what
// this run actually changed in the operator's settings file.
const settingsBefore = structuredClone(settings);

// permissions-plan reports without touching the file; every other op falls through
// to the write below.
let readOnly = false;
// Folder-shared install history: persisted only after a successful settings write.
let askOffered: { file: string; entries: string[] } | undefined;

switch (op) {
  case 'permissions-plan': {
    console.log(JSON.stringify({ ...planPermissions(settings), missing_deny: missingFloorDeny(resolvedTarget) }));
    readOnly = true;
    break;
  }

  case 'permissions-sync': {
    // Plan first: the diff is computed against the pre-merge state, so the printed
    // result is exactly what this run changed.
    const plan = planPermissions(settings);
    // Nothing to do: don't rewrite the file. `hermitd update` runs this whenever it
    // moves the core plugin, and a target that is already current must not come back reformatted
    // (or with a fresh mtime) just for having been checked.
    if (plan.missing.length === 0 && plan.obsolete.length === 0 && plan.obsolete_deny.length === 0) readOnly = true;
    else {
      mergeAllow(settings, HERMIT_ALLOW);
      removePermissions(settings, 'allow', plan.obsolete);
      removePermissions(settings, 'deny', plan.obsolete_deny);
    }
    let otherFile;
    if (hatchTarget && path.basename(resolvedTarget) === settingsFile(hatchTarget)) {
      const otherName = settingsFile(hatchTarget === 'local' ? 'committed' : 'local');
      const otherPath = path.join(path.dirname(resolvedTarget), otherName);
      // Lenient: a malformed other file holds nothing to retire and must not block the target's sync.
      const other = readJson(otherPath);
      const { obsolete, obsolete_deny } = planPermissions(other);
      if (obsolete.length || obsolete_deny.length) {
        const before = structuredClone(other);
        removePermissions(other, 'allow', obsolete);
        removePermissions(other, 'deny', obsolete_deny);
        writeJson(otherPath, other);
        const settings_file = hatchTarget === 'local' ? '.claude/settings.json' : '.claude/settings.local.json';
        auditConfigChange(path.resolve(path.dirname(resolvedTarget), '..', '.hermit'), before, other, 'apply-settings', settings_file);
        otherFile = { settings_file, obsolete, obsolete_deny };
      }
    }
    console.log(JSON.stringify({ ...plan, ...(otherFile ? { other_file: otherFile } : {}) }));
    break;
  }

  case 'artifact-allow': {
    mergeAllow(settings, ['Artifact']);
    console.log('OK');
    break;
  }

  case 'artifact-revoke': {
    const removed = Array.isArray(settings?.permissions?.allow) && settings.permissions.allow.includes('Artifact');
    if (removed) removePermissions(settings, 'allow', ['Artifact']);
    else readOnly = true;
    console.log(JSON.stringify({ removed }));
    break;
  }

  case 'voice-render': {
    // The style file is local and gitignored. Selection lives in the launch overlay.
    readOnly = true;
    const projectRoot = path.dirname(path.dirname(path.resolve(targetFile)));
    const voice = readSettledConfig(path.join(projectRoot, '.hermit')).voice;
    const style = outputStyleFor(voice);
    if (style === null) {
      printJson({ status: 'skipped', reason: 'unset' });
      readOnly = true;
      break;
    }
    if (voice.style === 'custom') {
      if (path.basename(targetFile) !== 'settings.local.json') exitError('not_settings_local');
      // validate-config refuses `custom` without prose, so reaching here with none
      // means the config was hand-edited around that path. Fail loudly rather than
      // render an empty voice.
      const prose = typeof voice.prose === 'string' ? voice.prose.trim() : '';
      if (prose === '') exitError('voice_prose_empty');
      const template = fs.readFileSync(
        path.join(PLUGIN_ROOT, 'state-templates', 'hermit-voice.md.template'),
        'utf8',
      );
      // Verbatim: the operator's own words are the whole point of `custom`, and a
      // paraphrase here is the bug this replaced. Only the placeholder moves.
      // The replacement is a function, not a string: a string replacement expands
      // `$&`, `` $` ``, `$'` and `$1` inside the prose, so a voice mentioning `$&`
      // would render with the placeholder pasted back into it.
      const voiceFile = path.join(projectRoot, VOICE_FILE_REL);
      fs.mkdirSync(path.dirname(voiceFile), { recursive: true });
      writeFileAtomic(voiceFile, template.replace('{{VOICE_PROSE}}', () => prose));
    }
    printJson({ status: 'applied', style });
    break;
  }

  case 'deny': {
    const profile = rest[0];
    if (!['standard', 'hardened', 'ask-only', 'ask-stamp', 'deny-only'].includes(profile)) exitError();
    const { deny: denyEntries, ask: askEntries } = readSeedPatterns(PLUGIN_ROOT);

    const stateDir = path.resolve(path.dirname(resolvedTarget), '..', '.hermit/state');
    const hasState = fs.existsSync(stateDir) && fs.statSync(stateDir).isDirectory();
    if (profile === 'ask-stamp' && !hasState) {
      printJson({ status: 'skipped', reason: 'no_state_dir' });
      readOnly = true;
      break;
    }
    let offered: string[] = [];
    const offeredFile = path.join(stateDir, 'ask-offered.json');
    if (hasState && profile !== 'hardened') {
      try {
        offered = JSON.parse(fs.readFileSync(offeredFile, 'utf8'));
        if (!Array.isArray(offered) || offered.some(entry => typeof entry !== 'string')) exitError('invalid_ask_offered');
      } catch (error: any) {
        if (error.code !== 'ENOENT') exitError('invalid_ask_offered');
      }
    }
    const unoffered = askEntries.filter(entry => !offered.includes(entry));
    const stamp = () => {
      if (hasState) askOffered = { file: offeredFile, entries: [...new Set([...offered, ...askEntries])] };
    };

    if (profile === 'ask-only' || profile === 'ask-stamp' || profile === 'deny-only') {
      const existingDeny = new Set<string>(
        Array.isArray(settings?.permissions?.deny) ? settings.permissions.deny : [],
      );
      const seeded = denyEntries.some((e) => existingDeny.has(e));
      if (!seeded) {
        printJson({ status: 'skipped', reason: 'not_seeded' });
        readOnly = true;
        break;
      }
      if (profile === 'deny-only') {
        const added = mergePermissionKey(settings, 'deny', denyEntries);
        printJson({ added });
        if (added.length === 0) readOnly = true;
        break;
      }
      stamp();
      if (profile === 'ask-stamp') {
        readOnly = true;
        console.log('OK');
        break;
      }
      const added = mergeAsk(settings, unoffered);
      printJson({ added });
      if (added.length === 0) readOnly = true;
      break;
    }

    if (profile === 'hardened') {
      mergeDeny(settings, [...denyEntries, ...askEntries]);
      console.log('OK');
      break;
    }

    mergeDeny(settings, denyEntries);
    printJson({ added: mergeAsk(settings, unoffered) });
    stamp();
    break;
  }

  case 'deny-add': {
    const rules = rest.filter((r) => r);
    if (rules.length === 0) exitError();
    const added = mergePermissionKey(settings, 'deny', rules);
    if (added.length === 0) readOnly = true;
    console.log(JSON.stringify({ added: added.length > 0 }));
    break;
  }

  case 'fable-off': {
    const asked = rest[0] === 'asked';
    if (rest.length > (asked ? 1 : 0)) exitError();
    const { lists, fable, envs } = modelChoices!;
    const stateDir = path.join(project, '.hermit');
    const skip = (reason: string, extra: object = {}) => {
      readOnly = true;
      printJson({ status: 'skipped', reason, ...extra });
    };
    const unchecked = () => skip('plan_unreadable', {
      operator_note: 'The agent could not check which Claude plan it runs on. If it is Pro, ask the agent to stay off Fable, which needs paid usage credits on that plan.',
    });
    const appliedNote = asked ? {} : {
      operator_note: 'Fable needs paid usage credits on a Pro plan, so this agent is kept off it. Ask the agent if you want Fable back.',
    };
    const last = readHistory(stateDir, 'availableModels', 1).at(-1);
    if (last?.actor === 'apply-settings' && JSON.stringify(settings.availableModels) === JSON.stringify(MODELS_WITHOUT_FABLE)) {
      skip('already_off', appliedNote);
      break;
    }
    if (!asked) {
      // The list was here and is gone: someone took it out, and that choice stands.
      if (last) { skip('decided_before'); break; }
      // Before the lists: the user settings read here could be another account's.
      if (!onAgentAccount(project, envs)) { unchecked(); break; }
    }
    if (lists.length) { skip('list_exists', { files: lists.map(relative) }); break; }
    if (fable.length) { skip('fable_configured', { files: fable.map(relative) }); break; }
    if (!asked) {
      const plan = readPlan(project, readSettledConfig(stateDir), envs);
      if (plan === null) { unchecked(); break; }
      if (plan !== 'pro') { skip('not_pro', { plan }); break; }
    }
    settings.availableModels = [...MODELS_WITHOUT_FABLE];
    printJson({ status: 'applied', ...appliedNote });
    break;
  }

  case 'fable-on': {
    const others = modelChoices!.lists.filter(file => file !== resolvedTarget).map(relative);
    const extra = others.length ? { still_limited_by: others } : {};
    const current = settings.availableModels;
    if (current === undefined) {
      readOnly = true;
      printJson({ status: 'skipped', reason: 'not_set', ...extra });
    } else if (JSON.stringify(current) !== JSON.stringify(MODELS_WITHOUT_FABLE)) {
      readOnly = true;
      printJson({ status: 'refused', reason: 'operator_list', ...extra });
    } else {
      delete settings.availableModels;
      printJson({ status: 'applied', ...extra });
    }
    break;
  }

  case 'channel-env': {
    const channel = rest[0];
    const stateDir = rest[1];
    if (!channel || !stateDir) exitError();
    const stateDirKey = channelStateDirKey(channel);
    // An invalid env-var name is a key hermitd-start would never export.
    if (!stateDirKey) exitError('invalid_channel_name');
    readOnly = true;
    printJson({ key: stateDirKey, state_dir: stateDir, effective: 'next_start' });
    break;
  }

  default:
    emitJson({ error: `unknown_op:${op}`, valid_ops: [...SEALED_SETTINGS_OPS, ...TERMINAL_ONLY_SETTINGS_OPS] });
}

if (!readOnly) {
  writeJson(targetFile, settings);
  // The hermit state dir is a sibling of .claude/ — the ledger lives with the
  // rest of the hermit's state, not next to the settings file it describes.
  const stateDir = path.resolve(path.dirname(targetFile), '..', '.hermit');
  const target = path.basename(targetFile) === 'settings.local.json'
    ? '.claude/settings.local.json'
    : '.claude/settings.json';
  auditConfigChange(stateDir, settingsBefore, settings, 'apply-settings', target);
}

if (askOffered) writeJson(askOffered.file, askOffered.entries);
