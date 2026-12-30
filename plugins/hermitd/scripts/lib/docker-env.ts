import { parseEnv } from 'node:util';

/**
 * The lines of `.env` whose value reached a Docker agent without part of its text, because Compose
 * expands `$` in unquoted and double-quoted values: an undefined name leaves nothing and `$$` becomes `$`.
 * `delivered` is the environment the container started with. A name that is defined is an intended
 * reference, and a value that matches neither reading was set somewhere else: both are left out.
 */
export function shortenedLines(text: string, delivered: Record<string, string>): number[] {
  const parsed = parseEnv(text);
  // The last line that sets a name is the one that counts.
  const assignments = new Map<string, { line: number; raw: string }>();
  for (const [index, line] of text.split('\n').entries()) {
    const match = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*[=:]\s*(.*?)\s*$/.exec(line);
    if (match) assignments.set(match[1], { line: index + 1, raw: match[2] });
  }
  return [...assignments].flatMap(([name, { line, raw }]) => {
    if (raw.startsWith("'")) return [];
    // Unquoted text is read here and not from `parseEnv`, which ends it at any `#`.
    const value = raw.startsWith('"') ? parsed[name] ?? '' : raw.replace(/\s#.*$/, '');
    let shortened = false;
    const read = value.replace(/\$(?:(\$)|\{(\w+)\}|([A-Za-z_]\w*))/g, (_, escaped, braced, plain) => {
      const known = escaped ? undefined : delivered[braced ?? plain];
      if (known === undefined) shortened = true;
      return escaped ? '$' : known ?? '';
    });
    return shortened && delivered[name] === read ? [line] : [];
  }).sort((a, b) => a - b);
}
