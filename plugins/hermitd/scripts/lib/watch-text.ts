// What a watch runs, as one text to review and pin (lib/script-pins.ts, kind `watch`): its own command, and the text of
// each project or host script that command starts. Any other file it uses is not looked at.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { commandsIn } from './bash-rules';
import { sha256 } from './hash';

type Json = any;

export const isWatchKey = (key: string): boolean => key.startsWith('watch:');

/** An id is free text in config, so one that is no plain name goes by its hash. */
export const watchKey = (id: string): string => `watch:${/^[\w.-]+$/.test(id) ? id : sha256(id).slice(0, 16)}`;

const SHELL = /^(?:ba|da|z|k|a|fi)?sh$/;
const INTERPRETER = /^(?:python[\d.]*|node|bun|deno|uv|ruby|perl|php|lua|Rscript|pwsh|tsx|ts-node)$/;
/** Flags whose value is the program itself, so no file follows. */
const INLINE = /^(?:-[a-zA-Z]*[ceE]|-[mp]|--eval|--print|--command)$/;
/** Flags whose value is a file or folder that is not the script. */
const VALUE = /^(?:-r|--(?:config|cwd|directory|project|env-file(?:-if-exists)?|require|import|preload|loader|tsconfig(?:-override)?|import-map|lock|with-requirements))$/;
const SHELL_VALUE = /^(?:[-+][a-zA-Z]*[oO]|--(?:rcfile|init-file))$/;
const SECRET = /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pgpass|\.git-credentials|\.?credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519).*|.*\.(?:pem|key|p12|pfx))$/i;
const isSecret = (file: string): boolean => SECRET.test(path.basename(file));

/** The check of a poller command, else the command itself. */
export function innerCommand(command: string): string {
  const check = /^(?:\S+\s+)?\S*watch-poll(?:\.ts)?\s[^\n]*?\s--\s+([\s\S]+)$/.exec(command)?.[1].trim();
  return check === undefined ? command : onlyWord(check) ?? check;
}

const words = (text: string): string[] => text.match(/(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+/g) ?? [];
const unquote = (word: string): string => word.replace(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g,
  (_, single, double, escaped) => single ?? double?.replace(/\\([$`"\\])/g, '$1') ?? escaped);
const onlyWord = (text: string): string | null => words(text).length === 1 ? unquote(text) : null;

/** The script file one simple command starts, as written, or null. */
function scriptOf(argv: string[], exists: (file: string) => boolean): string | null {
  const [program, ...args] = argv;
  const name = path.basename(program ?? '');
  if (name === 'env') return scriptOf(args.slice(args.findIndex(arg => !/^-|=/.test(arg))), exists);
  const shell = SHELL.test(name);
  if (!shell && !INTERPRETER.test(name) && program !== '.' && program !== 'source') return program?.includes('/') ? program : null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '<' || (!shell && args[i] === 'run')) continue;
    if (args[i].startsWith('-')) {
      if (shell ? /^-[a-z]*c$/.test(args[i]) : INLINE.test(args[i])) return null;
      continue;
    }
    // What follows a flag may be its value.
    if (args[i - 1]?.startsWith('-') && ((shell ? SHELL_VALUE : VALUE).test(args[i - 1]) || !exists(args[i]) || isSecret(args[i]))) continue;
    return args[i];
  }
  return null;
}

function scriptFiles(command: string, root: string): Map<string, string> {
  const found = new Map<string, string>();
  let cwd = root;
  const expand = (file: string) => path.resolve(cwd, file.replace(/^~(?=\/)|\$HOME\b|\$\{HOME\}/, os.homedir()).replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, root));
  const exists = (file: string) => { try { return fs.statSync(expand(file)).isFile(); } catch { return false; } };
  const read = (text: string, depth: number) => {
    for (const line of commandsIn(text, true)) {
      const argv = words(line).map(unquote);
      if (argv[0] === 'cd' && argv[1]) { cwd = expand(argv[1]); continue; }
      const inline = SHELL.test(path.basename(argv[0] ?? '')) ? argv.findIndex(arg => /^-[a-z]*c$/.test(arg)) : -1;
      // A `-c` after the script is the script's own.
      const operand = argv.findIndex((arg, i) => i > 0 && !/^[-+]/.test(arg) && !SHELL_VALUE.test(argv[i - 1]));
      if (inline > 0 && (operand < 0 || inline < operand) && depth < 3) { read(argv[inline + 1] ?? '', depth + 1); continue; }
      const file = scriptOf(argv, exists);
      // hermitd's own scripts ship with it and change with every release.
      if (file && !file.includes('CLAUDE_PLUGIN_ROOT') && path.basename(file) !== 'hermitd-run' && exists(file)) found.set(expand(file), file);
    }
  };
  read(innerCommand(command), 0);
  return found;
}

/** Its text, or null for a secret file, which nothing opens, and for a compiled program, which is no script. */
function scriptText(file: string): string | null {
  if (isSecret(file) || isSecret(fs.realpathSync(file))) return null;
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(80);
    return head.subarray(0, fs.readSync(fd, head, 0, 80, 0)).includes(0) ? null : fs.readFileSync(file, 'utf8');
  } finally { fs.closeSync(fd); }
}

/** The pinned text of a watch. JSON, so no command can read as another command with a script. */
export function watchText(hermitDir: string, command: string): string {
  const scripts: { path: string; text: string }[] = [];
  for (const [file, shown] of scriptFiles(command, path.dirname(path.resolve(hermitDir)))) {
    try {
      const text = scriptText(file);
      if (text !== null) scripts.push({ path: shown, text });
    } catch { /* Gone or unreadable: a later run reads it. */ }
  }
  return JSON.stringify({ command, scripts }, null, 1) + '\n';
}

export function parseWatchText(text: string): { command: string; scripts: { path: string; text: string }[] } {
  return JSON.parse(text) as Json;
}
