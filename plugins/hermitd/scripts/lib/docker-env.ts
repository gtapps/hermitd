// One assignment. A quoted value may span lines, so text inside it is never taken for another one.
const ASSIGNMENT = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*[=:][ \t]*('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^\r\n]*)/gms;

const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

/**
 * The lines of `.env` whose value reached a Docker agent without part of its text, because Compose
 * expands `$` in unquoted and double-quoted values: an undefined name leaves nothing and `$$` becomes `$`.
 * `delivered` is the environment the container started with. Compose knows the names in `.env` and in
 * the host's shell, not the ones the image sets. A name from the shell gives a value that does not match
 * here, so it is left out like any value set somewhere else, unless the shell has it empty.
 */
export function shortenedLines(text: string, delivered: Record<string, string>): number[] {
  // The last line that sets a name is the one that counts.
  const assignments = new Map<string, { line: number; raw: string }>();
  for (const match of text.matchAll(ASSIGNMENT)) {
    assignments.set(match[1], { line: text.slice(0, match.index).split('\n').length, raw: match[2] });
  }
  return [...assignments].flatMap(([name, { line, raw }]) => {
    // Compose's own `environment:` sets GH_TOKEN, so `.env` never supplies it.
    if (raw.startsWith("'") || name === 'GH_TOKEN') return [];
    const quoted = raw.startsWith('"');
    // Unquoted text has no escapes, so its backslashes are doubled to stay as they are.
    const value = quoted ? raw.slice(1, -1) : raw.replace(/\s+#.*$/, '').trimEnd().replaceAll('\\', '\\\\');
    let shortened = false;
    const read = value.replace(/\\([abfnrtv"$\\])|\$(?:(\$)|\{(\w+)(?:(:?)-([^{}$\\]*))?\}|([A-Za-z_]\w*))/g, (_, escape, escaped, braced, colon, fallback, plain) => {
      if (escape) return ESCAPES[escape] ?? escape;
      const known = !escaped && assignments.has(braced ?? plain) ? delivered[braced ?? plain] ?? '' : undefined;
      if (fallback !== undefined && (known === undefined || (colon && !known))) return fallback;
      if (known !== undefined) return known;
      shortened = true;
      return escaped ? '$' : '';
    });
    return shortened && delivered[name] === read ? [line] : [];
  }).sort((a, b) => a - b);
}
