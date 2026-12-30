import { parseEnv } from 'node:util';

// One assignment. A quoted value may span lines, so text inside it is never taken for another one.
const ASSIGNMENT = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*[=:][ \t]*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^\r\n]*)/gms;

/**
 * The lines of `.env` whose value reached a Docker agent without part of its text, because Compose
 * expands `$` in unquoted and double-quoted values: an undefined name leaves nothing and `$$` becomes `$`.
 * `delivered` is the environment the container started with. Compose knows the names in `.env` and in
 * the host's shell, not the ones the image sets. A name from the shell gives a value that does not match
 * here, so it is left out like any value set somewhere else, unless the shell has it empty.
 */
export function shortenedLines(text: string, delivered: Record<string, string>): number[] {
  const parsed = parseEnv(text);
  // The last line that sets a name is the one that counts.
  const assignments = new Map<string, { line: number; raw: string }>();
  for (const match of text.matchAll(ASSIGNMENT)) {
    assignments.set(match[1], { line: text.slice(0, match.index).split('\n').length, raw: match[2] });
  }
  return [...assignments].flatMap(([name, { line, raw }]) => {
    if (raw.startsWith("'")) return [];
    // Unquoted text is read here and not from `parseEnv`, which ends it at any `#`.
    const value = raw.startsWith('"') ? parsed[name] ?? '' : raw.replace(/\s+#.*$/, '').trimEnd();
    let shortened = false;
    const read = value.replace(/\$(?:(\$)|\{(\w+)\}|([A-Za-z_]\w*))/g, (_, escaped, braced, plain) => {
      if (!escaped && assignments.has(braced ?? plain)) return delivered[braced ?? plain] ?? '';
      shortened = true;
      return escaped ? '$' : '';
    });
    return shortened && delivered[name] === read ? [line] : [];
  }).sort((a, b) => a - b);
}
