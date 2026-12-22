import { createInterface } from 'node:readline/promises';

export const UPDATE_PROMPT_TIMEOUT_MS = 10 * 60_000;

export async function askTerminal(question: string, signal: AbortSignal): Promise<string | null> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise<string | null>(resolve => terminal.once('close', () => resolve(null)));
  try { return await Promise.race([terminal.question(question, { signal }), closed]); }
  finally { terminal.close(); }
}

export async function askWithTimeout(
  question: (signal: AbortSignal) => string | Promise<string | null>,
  timeoutMs: number,
): Promise<string | null | undefined> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(() => {
      resolve(undefined);
      abort.abort();
    }, timeoutMs);
  });
  try { return await Promise.race([timeout, question(abort.signal)]); }
  finally { clearTimeout(timer); }
}
