import fs from 'node:fs';
import path from 'node:path';
import { appendJsonlLine } from './append-jsonl';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
import { claudeStateFile } from './setup-token';

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Resident tool calls while a task is open that make it due for skill review. */
export const REVIEW_CALLS = 10;
const ALLOWED_KEYS = new Set(['name', 'description', 'when_to_use', 'argument-hint', 'arguments', 'paths', 'disable-model-invocation', 'user-invocable', 'metadata']);
export type Lint = { errors: string[]; warnings: string[] };
export type SkillAction = 'create' | 'patch' | 'pin' | 'unpin' | 'rollback' | 'archive' | 'restore';
export type LedgerLine = { ts: string; skill: string; action: SkillAction; origin?: string; lint?: Lint };
export type SkillUsage = Record<string, unknown>;

export function usageTime(entry: unknown): number {
  if (!entry || typeof entry !== 'object' || !('lastUsedAt' in entry)) return NaN;
  const value = entry.lastUsedAt;
  return typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
}

export function lastSkillUse(usage: SkillUsage, name: string): number {
  let latest = NaN;
  for (const [key, entry] of Object.entries(usage)) {
    if (key !== name && !key.endsWith(`:${name}`)) continue;
    const time = usageTime(entry);
    if (Number.isFinite(time) && (!Number.isFinite(latest) || time > latest)) latest = time;
  }
  return latest;
}

function frontmatter(text: string): { raw: string; body: string } {
  if (!/^---\r?\n/.test(text)) throw new Error('Missing frontmatter');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new Error('Unterminated frontmatter');
  return { raw: match[1], body: text.slice(match[0].length) };
}

function keys(text: string): Set<string> {
  let raw: string;
  try { raw = frontmatter(text).raw; } catch { return new Set(); }
  const result = new Set<string>();
  for (const line of raw.split('\n')) {
    const match = /^([^\s:#][^:]*):/.exec(line);
    if (match) result.add(match[1].trim().replace(/^(['"])(.*)\1$/, '$2'));
  }
  // YAML also permits flow mappings and quoted keys. Parsing catches those;
  // raw scanning above still fences ordinary keys in an unfinished draft.
  try {
    const parsed = Bun.YAML.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of Object.keys(parsed)) result.add(key);
    }
  } catch { /* lint reports malformed frontmatter after the write */ }
  return result;
}

/** The chat a job belongs to, `none:none` when it names none, or null when the skill is no job. */
export function jobChat(text: string): string | null {
  try {
    const metadata = (Bun.YAML.parse(frontmatter(text).raw) as any)?.metadata;
    return metadata?.kind === 'job' ? String(metadata.chat ?? 'none:none') : null;
  } catch { return null; }
}

/** `file` is the path relative to the skill folder. Existing forbidden content may stay. */
export function checkWrite(file: string, current: string, next: string): string | null {
  const relative = file.replaceAll('\\', '/');
  if ((relative !== 'SKILL.md' && !/^(references|templates)\/[^/]/.test(relative))
    || relative.split('/').some(part => part === '..' || part === '.')) {
    return 'Learned skills may contain only SKILL.md, references/** and templates/**';
  }
  if (relative === 'SKILL.md') {
    if (next.length > 20000) return 'SKILL.md exceeds 20,000 characters';
    const previous = keys(current);
    for (const key of keys(next)) {
      if (!ALLOWED_KEYS.has(key) && !previous.has(key)) return `Forbidden frontmatter key: ${key}`;
    }
  }
  const shellBlocks = (text: string): string[] => text.match(/!`[^`]*(?:`|$)|^\s*```![^\n]*/gm) ?? [];
  const previous = shellBlocks(current);
  for (const block of shellBlocks(next)) {
    const index = previous.indexOf(block);
    if (index < 0) return 'Inline shell blocks are forbidden in learned skills';
    previous.splice(index, 1);
  }
  return null;
}

export function lint(skillDir: string): Lint {
  const errors: string[] = [];
  const warnings: string[] = [];
  try {
    const text = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    const { raw, body } = frontmatter(text);
    const data = Bun.YAML.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Unparsable frontmatter');
    // Claude Code defaults a missing name to the folder name.
    const name = data.name ?? path.basename(skillDir);
    if (name !== path.basename(skillDir)) errors.push('Skill name must equal folder name');
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) errors.push('Invalid skill name');
    if (String(data.description ?? '').length + String(data.when_to_use ?? '').length > 1536) warnings.push('Description and when_to_use exceed listing cap (1,536 characters)');
    for (const match of body.matchAll(/\]\((references\/[^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (!fs.existsSync(path.join(skillDir, match[1]))) warnings.push(`Missing reference: ${match[1]}`);
    }
    if ((body.match(/(?:#\d+|(?:issues|pull)\/\d+)/g) ?? []).length >= 5) warnings.push('Dense issue/PR references resemble an incident log');
    if (body.length > 12000) warnings.push('Skill body exceeds 12,000 characters');
  } catch (error) {
    errors.push(error instanceof Error ? error.message : 'Unparsable frontmatter');
  }
  return { errors, warnings };
}

type SkillFile = { link: boolean; content: Buffer };

function sameFile(a: SkillFile | undefined, b: SkillFile): boolean {
  return a?.link === b.link && a.content.equals(b.content);
}

/** Every file and link in a skill folder by relative path. A link's content is its target path; it is never followed. */
function skillFiles(dir: string): Map<string, SkillFile> {
  const files = new Map<string, SkillFile>();
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const link = entry.isSymbolicLink();
    if (link || entry.isFile()) files.set(path.relative(dir, file), { link, content: link ? Buffer.from(fs.readlinkSync(file)) : fs.readFileSync(file) });
  }
  return files;
}

function sameFolder(a: string, b: string): boolean {
  const left = skillFiles(a);
  const right = skillFiles(b);
  return left.size === right.size && [...left].every(([file, value]) => sameFile(right.get(file), value));
}

/** All state belongs to the resident; hermit is its resolved .hermit directory. */
export class LearnedSkills {
  readonly state: string;
  readonly root: string;
  constructor(readonly hermit: string) {
    this.state = path.join(hermit, 'state');
    this.root = path.join(path.dirname(hermit), '.claude', 'skills');
  }
  skillUsage(): SkillUsage {
    return this.usageMap()?.usage ?? {};
  }
  /** The usage map and the config folder it came from, or null when it cannot be read. */
  usageMap(): { scope: string; usage: SkillUsage } | null {
    // A launch with no CLAUDE_CONFIG_DIR stamps no config_dir; Claude Code's default file applies.
    try {
      const runtime = JSON.parse(fs.readFileSync(path.join(this.state, 'runtime.json'), 'utf8'));
      const file = claudeStateFile(runtime?.config_dir || undefined);
      const usage = JSON.parse(fs.readFileSync(file, 'utf8'))?.skillUsage;
      return { scope: path.dirname(file), usage: usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : {} };
    } catch { return null; }
  }
  changedSince(sinceMs: number): boolean {
    let skills: string[];
    try { skills = fs.readdirSync(this.root); } catch { return false; }
    return skills.some(skill => {
      try { return fs.statSync(path.join(this.root, skill, 'SKILL.md')).ctimeMs >= sinceMs; } catch { return false; }
    });
  }
  skillDir(skill: string): string {
    // Keep paths contained even for an invalid draft name: lint must report it.
    if (!skill || skill === '.' || skill === '..' || /[\\/]/.test(skill) || path.isAbsolute(skill)) throw new Error('Invalid skill name');
    return path.join(this.root, skill);
  }
  ledger(): LedgerLine[] {
    try {
      return fs.readFileSync(path.join(this.state, 'skill-ledger.jsonl'), 'utf8').split('\n').flatMap(line => {
        try { return [JSON.parse(line) as LedgerLine]; } catch { return []; }
      });
    } catch { return []; }
  }
  record(skill: string, action: SkillAction, details: Pick<LedgerLine, 'origin' | 'lint'> = {}): void {
    this.skillDir(skill);
    fs.mkdirSync(this.state, { recursive: true });
    const error = appendJsonlLine(path.join(this.state, 'skill-ledger.jsonl'), JSON.stringify({ ts: new Date().toISOString(), skill, action, ...details }));
    if (error) throw new Error(error);
  }
  isLearned(skill: string): boolean { return this.ledger().some(line => line.skill === skill && line.action === 'create'); }
  pins(): Set<string> {
    const result = new Set<string>();
    for (const line of this.ledger()) {
      if (line.action === 'pin') result.add(line.skill);
      if (line.action === 'unpin') result.delete(line.skill);
    }
    return result;
  }
  /** Revision folders, oldest first. The newest one is the text last seen. */
  private revisions(skill: string): string[] {
    const history = path.join(this.state, 'skill-history', skill);
    try { return fs.readdirSync(history).sort().map(name => path.join(history, name)); } catch { return []; }
  }
  private unsaved(skill: string): boolean {
    const latest = this.revisions(skill).at(-1);
    return !latest || !sameFolder(this.skillDir(skill), latest);
  }
  /** Hooks for parallel tool calls and a rollback overlap. A hook takes this once and has 3 seconds in all. */
  private locked<T>(operation: () => T): T {
    fs.mkdirSync(this.state, { recursive: true });
    const lock = path.join(this.state, 'skill-history.lock');
    if (!acquireLockWithWait(lock, 1000)) throw new Error('skill_history_locked');
    try {
      return operation();
    } finally {
      // Best effort: what cannot be deleted, such as a read-only folder, must not stop later saves and rollbacks.
      try { fs.rmSync(this.scratch, { recursive: true, force: true }); } catch {}
      releaseLock(lock);
    }
  }
  /** Revisions enter and leave history by rename, so a stopped process never leaves a partial one to roll back to. */
  private get scratch(): string { return path.join(this.state, 'skill-history.tmp'); }
  /** A new path in scratch, never one that an earlier failed cleanup still occupies. */
  private aside(): string {
    fs.mkdirSync(this.scratch, { recursive: true });
    return path.join(this.scratch, crypto.randomUUID());
  }
  /** Copy the current folder into history. Call under the lock, for an unsaved skill. */
  private copyRevision(skill: string): void {
    const history = path.join(this.state, 'skill-history', skill);
    fs.mkdirSync(history, { recursive: true });
    // Always sorts after the newest one, also within one millisecond and after the clock moved back.
    const last = path.basename(this.revisions(skill).at(-1) ?? '');
    const stamp = [new Date().toISOString().replaceAll(':', '-'), last.slice(0, 24)].sort()[1];
    const revision = `${stamp}-${(BigInt(last.slice(25)) + 1n).toString().padStart(24, '0')}`;
    const copy = this.aside();
    // The real folder: when the skill folder is itself a link, copying the link would save no text.
    fs.cpSync(fs.realpathSync(this.skillDir(skill)), copy, { recursive: true, verbatimSymlinks: true });
    fs.renameSync(copy, path.join(history, revision));
    for (const old of this.revisions(skill).slice(0, -5)) fs.renameSync(old, this.aside());
  }
  /** Save the current folder unless the newest revision already matches it. */
  saveRevision(skill: string): void {
    if (!fs.existsSync(this.skillDir(skill))) return;
    this.locked(() => { if (this.unsaved(skill)) this.copyRevision(skill); });
  }
  /** The revision a rollback goes back to. */
  rollbackTarget(skill: string): string | undefined {
    return this.revisions(skill).findLast(revision => !sameFolder(this.skillDir(skill), revision));
  }
  /** Go back to the newest revision that differs from the current text. It stays in history as the last seen text. */
  restoreRevision(skill: string): boolean {
    const destination = this.skillDir(skill);
    return this.locked(() => {
      // An archived skill comes back through restore; rolling it back here would strand the archived copy.
      if (!fs.existsSync(destination)) return false;
      const revisions = this.revisions(skill);
      const target = this.rollbackTarget(skill);
      if (!target) return false;
      const restored = this.aside();
      fs.cpSync(target, restored, { recursive: true, verbatimSymlinks: true });
      // Before the swap: after a stop here or later the next rollback must find this target, not a newer text.
      for (const undone of revisions.slice(revisions.indexOf(target) + 1)) fs.renameSync(undone, this.aside());
      // Swapped by rename, so the live folder never holds half of a restored text.
      fs.renameSync(destination, this.aside());
      fs.renameSync(restored, destination);
      this.record(skill, 'rollback');
      return true;
    });
  }
  /**
   * Save every learned skill that changed since it was last seen, whoever changed it. Lints, checks and
   * records only those changed at or after `sinceMs`; it never restores, since the writer is unknown.
   */
  saveChanged(sinceMs: number): Array<Lint & { skill: string }> {
    const reports: Array<Lint & { skill: string }> = [];
    const changed = (skill: string): boolean => {
      // An unreadable skill must not hide the others.
      try { return fs.existsSync(this.skillDir(skill)) && this.unsaved(skill); } catch { return false; }
    };
    // Unlocked first: this runs after every Bash call and nearly always finds nothing.
    const found = [...new Set(this.ledger().filter(line => line.action === 'create').map(line => line.skill))].filter(changed);
    if (!found.length) return reports;
    this.locked(() => {
      for (const skill of found.filter(changed)) {
        try {
          const report = this.saveAndCheck(skill, sinceMs);
          if (report) reports.push({ skill, ...report });
        } catch { /* as above */ }
      }
    });
    return reports;
  }
  private saveAndCheck(skill: string, sinceMs: number): Lint | null {
    const dir = this.skillDir(skill);
    const previous = this.revisions(skill).at(-1);
    const before = previous ? skillFiles(previous) : new Map<string, SkillFile>();
    this.copyRevision(skill);
    const entries = [dir, ...(fs.readdirSync(dir, { recursive: true }) as string[]).map(file => path.join(dir, file))];
    if (!entries.some(entry => fs.lstatSync(entry).ctimeMs >= sinceMs)) return null;
    const refused = new Set<string>();
    for (const [file, value] of skillFiles(dir)) {
      const old = before.get(file);
      if (sameFile(old, value)) continue;
      // The text behind a link is neither checked nor saved, and it can change later unseen.
      const reason = value.link ? `Learned skills may not contain links: ${file}`
        : checkWrite(file, old?.content.toString('utf8') ?? '', value.content.toString('utf8'));
      if (reason) refused.add(reason);
    }
    const result = lint(dir);
    this.record(skill, 'patch', { lint: result });
    return { errors: [...result.errors, ...refused], warnings: result.warnings };
  }
  archivedOnce(): Set<string> {
    try { return new Set(JSON.parse(fs.readFileSync(path.join(this.state, 'skill-archived.json'), 'utf8'))); } catch { return new Set(); }
  }
  archive(skill: string): boolean {
    const source = this.skillDir(skill);
    const destination = path.join(this.state, 'skill-archive', skill);
    if (!this.isLearned(skill) || !fs.existsSync(source) || fs.existsSync(destination)) return false;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.renameSync(source, destination);
    const once = this.archivedOnce();
    once.add(skill);
    writeFileAtomic(path.join(this.state, 'skill-archived.json'), JSON.stringify([...once]));
    this.record(skill, 'archive');
    return true;
  }
  restore(skill: string): boolean {
    const destination = this.skillDir(skill);
    const source = path.join(this.state, 'skill-archive', skill);
    if (!fs.existsSync(source) || fs.existsSync(destination)) return false;
    fs.mkdirSync(this.root, { recursive: true });
    fs.renameSync(source, destination);
    this.record(skill, 'restore');
    return true;
  }
}
