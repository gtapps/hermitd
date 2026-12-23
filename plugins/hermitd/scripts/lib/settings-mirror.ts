// settings-mirror.ts: the part of the operator's local settings that is safe to back up.
//
// The backup refuses the settings files themselves because `env`, hooks and approved
// commands are free text that can hold a secret in any form. This copies only settings
// with a known plain shape and names the rest, so a restore can put rules and plugins
// back. Command text is never copied: no check can recognize a password in it.

import fs from 'node:fs';
import path from 'node:path';
import { isDict } from './channel-config';
import { writeFileAtomic } from './md-write';
import { scanCredentials } from './sanitize';
import { LISTS } from './settings/operator-auto-mode';

type Json = any;

export const SETTINGS_MIRROR = 'settings-mirror.json';
const SOURCES = ['.claude/settings.local.json', '.hermit/claude-settings.json'];

const RULE_LISTS = ['allow', 'deny', 'ask'];
const RULE_RE = /^([A-Za-z][A-Za-z0-9_-]*)(?:\((.*)\))?$/;
// Tools whose rule body is a path, a domain or a name, never a command.
const PLAIN_BODY_TOOLS = new Set(['Read', 'Edit', 'Write', 'Glob', 'Grep', 'NotebookEdit', 'WebFetch', 'Skill', 'Agent']);
const PLAIN_BODY_RE = /^[A-Za-z0-9 _./*~:-]+$/;
const SECRET_WORD_RE = /passw|secret|token|credential|api[_-]?key/i;

/** A long run with a digit or mixed case, a known credential, or a URL login. */
function tokenish(s: string): boolean {
  if (scanCredentials(s) || /:\/\/[^/\s]*@/.test(s)) return true;
  return (s.match(/[A-Za-z0-9_+=-]{20,}/g) ?? []).some(run => /[0-9]/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run)));
}

// An authentication header, or a value in a URL query.
const AUTH_RES = [/authorization\s*:/i, /\bbearer\s+\S{8,}/i, /\b[Bb]asic\s+(?=\S*[A-Z0-9=])[A-Za-z0-9+/=]{8,}/, /[?&][^=\s&]+=\S/];

/** An approval sentence is free text, so it gets more checks than a name or a path. */
function sentenceOk(s: Json): boolean {
  if (typeof s !== 'string' || tokenish(s) || AUTH_RES.some(re => re.test(s))) return false;
  // Base64 text can hold slashes, which split it into runs too short for tokenish.
  return !(s.match(/[A-Za-z0-9_+/=-]{32,}/g) ?? []).some(run => /[0-9]/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run));
}

const nameOk = (s: Json): boolean => typeof s === 'string' && /^[A-Za-z0-9_.@:-]{1,100}$/.test(s) && !tokenish(s);

/** Names of settings and variables, which are often long: only an unbroken run counts. */
const labelOk = (s: string): boolean => /^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(s) && !scanCredentials(s)
  && !(s.match(/[A-Za-z0-9]{20,}/g) ?? []).some(run => /[0-9]/.test(run));

function ruleOk(rule: Json): boolean {
  if (typeof rule !== 'string' || scanCredentials(rule) || SECRET_WORD_RE.test(rule)) return false;
  const m = RULE_RE.exec(rule);
  if (!m) return false;
  const [, tool, body] = m;
  // Tool names join words with underscores (mcp__server__tool), so only an unbroken run counts.
  if (/[A-Za-z0-9]{20,}/.test(tool)) return false;
  return body === undefined || (PLAIN_BODY_TOOLS.has(tool) && PLAIN_BODY_RE.test(body) && !tokenish(body));
}

/** Split parsed settings into what is safe to copy and the names of what is not. */
export function mirrorSettings(settings: Json): { copied: Json; left_out: Json } {
  const copied: Json = {};
  const keys = new Set<string>();
  const left_out: Json = { keys: [] };

  // A list that is malformed or loses every entry is not copied at all: an empty
  // `hard_deny` would replace Claude Code's built-in one.
  const copyList = (to: Json, name: string, value: Json, key: string, ok: (s: Json) => boolean): void => {
    const kept = Array.isArray(value) ? value.filter(ok) : [];
    if (!Array.isArray(value) || kept.length < value.length) keys.add(key);
    if (kept.length || (Array.isArray(value) && !value.length)) to[name] = kept;
  };
  const nameLeftOut = (label: string): boolean => {
    if (labelOk(label)) return true;
    left_out.unnamed = (left_out.unnamed ?? 0) + 1;
    return false;
  };

  for (const [key, value] of Object.entries<Json>(settings)) {
    if (key === 'enabledPlugins' && isDict(value)) {
      const entries = Object.entries<Json>(value);
      const kept = entries.filter(([id, on]) => nameOk(id) && typeof on === 'boolean');
      copied[key] = Object.fromEntries(kept);
      if (kept.length < entries.length) keys.add(key);
    } else if (key === 'enabledMcpjsonServers' || key === 'disabledMcpjsonServers') {
      copyList(copied, key, value, key, nameOk);
    } else if (key === 'enableAllProjectMcpServers' && typeof value === 'boolean') {
      copied[key] = value;
    } else if (key === 'autoMode' && isDict(value)) {
      copied[key] = {};
      for (const [name, sentences] of Object.entries<Json>(value)) {
        if (LISTS.some(l => l === name)) copyList(copied[key], name, sentences, key, sentenceOk);
        else keys.add(key);
      }
    } else if (key === 'permissions' && isDict(value)) {
      copied[key] = {};
      left_out.rules = {};
      for (const [name, rules] of Object.entries<Json>(value)) {
        if (!RULE_LISTS.includes(name) || !Array.isArray(rules)) { keys.add(key); continue; }
        copied[key][name] = rules.filter(ruleOk);
        left_out.rules[name] = rules.length - copied[key][name].length;
      }
    } else {
      if (nameLeftOut(key)) keys.add(key);
      if (key === 'env' && isDict(value)) left_out.env = Object.keys(value).filter(nameLeftOut);
    }
  }
  left_out.keys = [...keys];
  return { copied, left_out };
}

/** True when `dir` resolves to a folder outside `root`. Throws when either is absent. */
function linkedOutside(root: string, dir: string): boolean {
  return path.relative(fs.realpathSync(root), fs.realpathSync(dir)).split(path.sep)[0] === '..';
}

/** The mirror entry for one settings file, or null when the file is absent. */
function mirrorFile(root: string, rel: string): Json {
  const file = path.join(root, rel);
  let settings: Json;
  try {
    // A link, or a folder linked from outside the project, is not this project's to push.
    if (linkedOutside(root, path.dirname(file)) || !fs.lstatSync(file).isFile()) return { status: 'skipped', reason: 'not_a_project_file' };
    settings = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e: any) {
    return e?.code === 'ENOENT' ? null : { status: 'skipped', reason: 'unreadable' };
  }
  return isDict(settings) ? { status: 'copied', ...mirrorSettings(settings) } : { status: 'skipped', reason: 'unreadable' };
}

/**
 * Write the safe copy into `destDir`: the workspace's hermit dir in workspace mode, the
 * mirror repo's in mirror mode. Never throws, since a backup without it still counts.
 * Does nothing when `destDir` is linked from outside: that folder is not the backup's.
 */
export function syncSettingsMirror(destDir: string, root: string): void {
  try {
    if (linkedOutside(path.dirname(destDir), destDir)) return;
  } catch { return; }
  const dest = path.join(destDir, SETTINGS_MIRROR);
  try {
    const files: Json = {};
    for (const rel of SOURCES) {
      const entry = mirrorFile(root, rel);
      if (entry) files[rel] = entry;
    }
    if (!Object.keys(files).length) { fs.rmSync(dest, { force: true }); return; }
    // Wrapped under `files`, so it does nothing if copied over a real settings file.
    const note = 'Generated by the backup. Not a settings file. To restore, see docs/backup.md in the hermitd plugin.';
    writeFileAtomic(dest, JSON.stringify({ note, files }, null, 2) + '\n');
  } catch {
    // An older copy could hold a rule the operator has since removed.
    try { fs.rmSync(dest, { force: true }); } catch { /* nothing more to do */ }
  }
}
