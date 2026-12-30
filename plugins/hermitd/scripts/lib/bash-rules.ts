// Which shell commands a `Bash(...)` rule covers, read the way Claude Code reads its own permission rules
// (https://code.claude.com/docs/en/permissions). The spellings in tests/bash-rules.test.ts were run against Claude Code.
// It covers the normal ways to write a command. What `bash -c`, `eval`, a script or `ssh` runs inside is not read.

/** `Bash(<pattern>)`, the pattern with at least one character on one line. */
export const isBashRule = (name: string): boolean => /^Bash\([^\n]*\S[^\n]*\)$/.test(name);

/** Programs that only start the command after them. */
const WRAPPER = /^(?:command|builtin|exec|env|nohup|time|noglob|nice(?: -n \S+)?|stdbuf(?: -\S+)+|timeout(?: -\S+)* \S+|xargs(?: -\S+)*|sudo(?: -[ugh] \S+| -\S+)*) (?=\S)/;
/** Shell words and assignments in front of a command. */
const PREFIX = /^(?:(?:if|then|elif|else|do|while|until|!|\{) |[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s'"])*(?: |$))/;

/** Options git takes before its verb, as in `git -C <folder> push`. */
const GIT_OPTIONS = /^git(?: -[Cc] (?:'[^']*'|"[^"]*"|\S+)| --[\w-]+(?:=\S+)?)+ /;
/** A heredoc's text, which is data for the command that opens it. */
const HEREDOC = /(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[\s\S]*?(?:^|\n)[ \t]*\3(?=[\s;&|)]|$)/g;

/** One simple command with its wrappers gone and its program spelled as a bare name, unless `asWritten`. */
function plain(command: string, asWritten: boolean): string {
  let text = command.trim().replace(/\s+/g, ' ');
  for (let before = ''; before !== text;) {
    before = text;
    text = text.replace(PREFIX, '').replace(WRAPPER, '');
  }
  return asWritten ? text : text.replace(/^\S+/, word => word.replace(/["'\\]/g, '').replace(/^.*\//, ''));
}

/** Where the substitution opened just before `start` ends: at its `)`, or at the next backtick. */
function substitutionEnd(line: string, start: number, backtick: boolean): number {
  let depth = 1;
  let at = start;
  for (; at < line.length; at++) {
    if (!backtick && (line[at] === "'" || line[at] === '"')) at = Math.max(at, line.indexOf(line[at], at + 1));
    if (backtick ? line[at] === '`' : line[at] === ')' && --depth === 0) break;
    if (!backtick && line[at] === '(') depth++;
  }
  return at;
}

/** The simple commands a shell line runs, those in substitutions and subshells included. `asWritten` keeps each program's path. */
export function commandsIn(text: string, asWritten = false): string[] {
  const line = text.replace(HEREDOC, '$1');
  const found: string[] = [];
  let current = '';
  let quote = '';
  let depth = 0;
  const end = () => {
    const command = plain(current, asWritten);
    if (command) found.push(command);
    // git's own options do not hide its verb. Claude Code's rules miss that spelling, and `sudo`.
    if (GIT_OPTIONS.test(command)) found.push(command.replace(GIT_OPTIONS, 'git '));
    current = '';
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = '';
    } else if (ch === '\\') {
      current += ch + (line[++i] ?? '');
    } else if (ch === '`' || (ch === '$' && line[i + 1] === '(')) {
      const start = i + (ch === '`' ? 1 : 2);
      const stop = substitutionEnd(line, start, ch === '`');
      const inner = line.slice(start, stop);
      // `$((...))` is a sum: only the substitutions in it run anything.
      found.push(...commandsIn(ch === '$' && inner.startsWith('(') && inner.endsWith(')') ? `echo "${inner}"` : inner, asWritten));
      current += line.slice(i, stop + 1);
      i = stop;
    } else if (ch === '"') {
      quote = quote ? '' : '"';
      current += ch;
    } else if (quote) {
      current += ch;
    } else if (ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '#' && (current === '' || /\s/.test(line[i - 1]))) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++;
    } else if (/[;&|\n()]/.test(ch)) {
      // A `)` nothing opened ends a pattern of `case`, which is no command.
      if (ch === ')' && depth === 0) current = '';
      if (ch === '(') depth++;
      if (ch === ')' && depth > 0) depth--;
      end();
    } else {
      current += ch;
    }
  }
  end();
  return found;
}

const PLUGIN_CHANGES = ['install*', 'i *', 'uninstall*', 'remove*', 'enable*', 'disable*', 'marketplace add*', 'marketplace remove*', 'marketplace rm*'];

/** Other commands one right covers: later spellings of a flag that Claude Code's own pattern misses, and taking away what may be added. */
const ALSO: Record<string, string[]> = {
  'Bash(claude mcp add*)': ['Bash(claude mcp remove*)'],
  'Bash(claude plugin install*)': ['plugin', 'plugins'].flatMap(name => PLUGIN_CHANGES.map(change => `Bash(claude ${name} ${change})`)),
  'Bash(git push --force*)': ['Bash(git push -f*)', 'Bash(git push * --force*)', 'Bash(git push * -f*)'],
};

/** `*` is any text; a pattern ending in ` *`, its only star, also covers the bare command; `:*` at the end is ` *`. */
function patternOf(rule: string): RegExp {
  const pattern = rule.slice(5, -1).replace(/:\*$/, ' *');
  const text = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, ch => ch === '*' ? '[\\s\\S]*' : `\\${ch}`);
  const bare = pattern.indexOf('*') === pattern.length - 1 && pattern.endsWith(' *');
  return new RegExp(`^${bare ? `${text(pattern.slice(0, -2))}(?: [\\s\\S]*)?` : text(pattern)}$`);
}

/** The rules that cover something this shell line runs. */
export function rulesFor(line: string, rules: Iterable<string>): string[] {
  const commands = commandsIn(line);
  // hermitd's own scripts take their words as data, such as a question that names `Bash(*--no-verify*)`.
  const others = commands.filter(command => !command.startsWith('hermitd-run '));
  return [...rules].filter(rule => [rule, ...ALSO[rule] ?? []].some(spelling => {
    const pattern = patternOf(spelling);
    return (spelling.startsWith('Bash(*') ? others : commands).some(command => pattern.test(command));
  }));
}
