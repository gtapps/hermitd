// Runs a script that asks for hidden input on a real pseudo-terminal.

import path from 'node:path';

// Adds a line to the screen when the command leaves the terminal in another mode. macOS sets
// `pendin` when raw mode ends and clears it at the next read, so it is not part of the mode.
const CHECK_RESTORED = 'mode() { stty -a | tr -s "[:space:]" " " | sed "s/-*pendin //"; }; before=$(mode); "$@"; code=$?; [ "$(mode)" = "$before" ] || echo "terminal not restored"; exit $code';

/** Type each entry as soon as the next hidden prompt shows; `lines` is everything on the screen. */
export async function runTyped(bunArgs: string[], entries: string[], options: { cwd: string; env: Record<string, string | undefined> }): Promise<{ code: number; lines: string[] }> {
  let screen = '';
  let answered = 0;
  const child = Bun.spawn(['sh', '-c', CHECK_RESTORED, 'sh', process.execPath, '--preload', path.join(import.meta.dir, 'prompt-echo.ts'), ...bunArgs], {
    ...options, timeout: 5000,
    terminal: { data(terminal, bytes) {
      screen += Buffer.from(bytes).toString();
      while (answered < entries.length && screen.split('(not shown): ').length - 1 > answered) terminal.write(entries[answered++]);
    } },
  });
  const code = await child.exited;
  child.terminal?.close();
  return { code, lines: screen.trimEnd().split('\r\n') };
}
