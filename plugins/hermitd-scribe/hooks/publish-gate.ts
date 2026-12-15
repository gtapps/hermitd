// PreToolUse hook (matcher "Bash", if "Bash(*file-issue*)"): allows
// `file-issue.ts --publish` and `--comment` only on a proven operator turn
// (terminal or primary-operator channel turn, via core's `hermitd-run
// turn-origin`). Denies every other turn with no native permission prompt.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const MAX_STDIN_BYTES = 1024 * 1024;
const DENY_REASON =
  "Only the operator can publish or comment on GitHub issues, from the terminal or their own chat. Show them the sanitized preview and wait for their go-ahead.";

// Plain single-command read-only invocations of file-issue.ts that never write
// to GitHub and need no turn-origin check. Anything else mentioning
// file-issue.ts (including --publish, --comment, chained commands, or shell
// indirection) goes through the operator-turn check.
const PLAIN_ARG = /(?:'[^'\n]*'|"[^"\n$`\\]*"|[^\s;&|<>$`\\'"]+)/.source;
const SCRIPT_TOKEN = /(?:'[^'\n]*file-issue\.ts'|"[^"\n$`\\]*file-issue\.ts"|[^\s;&|<>$`\\'"]*file-issue\.ts)/.source;
const READ_ONLY_CALL = new RegExp(
  `^\\s*bun\\s+${SCRIPT_TOKEN}\\s+(?:--templates|--check\\s+${PLAIN_ARG}|classify\\s+${PLAIN_ARG}\\s+${PLAIN_ARG}\\s+${PLAIN_ARG})\\s*$`
);

export function needsOperatorTurn(command: string): boolean {
  if (!/file-issue(?:\.ts)?\b/.test(command.replace(/['"\\]/g, ""))) return false;
  if (READ_ONLY_CALL.test(command)) return false;
  return true;
}

export function findHermitdRun(startDir: string, projectDir = process.env.CLAUDE_PROJECT_DIR): string | null {
  if (projectDir && projectDir.trim()) {
    const pinned = path.join(path.resolve(projectDir), ".hermit", "bin", "hermitd-run");
    return fs.existsSync(pinned) ? pinned : null;
  }
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, ".hermit", "bin", "hermitd-run");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function emitDeny(reason = DENY_REASON): void {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }) + "\n"
  );
}

async function readBoundedStdin(): Promise<{ raw: string | null; oversize: boolean }> {
  let total = 0;
  let oversize = false;
  const chunks: Buffer[] = [];
  process.stdin.on("error", () => {});
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      oversize = true;
      continue;
    }
    chunks.push(buf);
  }
  if (oversize) return { raw: null, oversize: true };
  return { raw: Buffer.concat(chunks).toString("utf8"), oversize: false };
}

async function main(): Promise<void> {
  const { raw, oversize } = await readBoundedStdin();
  if (oversize) {
    emitDeny();
    return;
  }
  if (!raw?.trim()) return;

  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  if (payload?.tool_name !== "Bash") return;
  const command = typeof payload?.tool_input?.command === "string" ? payload.tool_input.command : "";
  if (!needsOperatorTurn(command)) return;

  const cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
  const runner = findHermitdRun(cwd);
  if (!runner) {
    emitDeny();
    return;
  }

  const res = spawnSync(runner, ["turn-origin"], {
    input: raw,
    cwd,
    encoding: "utf8",
    timeout: 4000,
  });

  if (res.status !== 0) {
    emitDeny();
    return;
  }

  try {
    const verdict = JSON.parse(res.stdout || "");
    if (verdict?.operator === true) return;
  } catch {}

  emitDeny();
}

if (import.meta.main) {
  main()
    .catch(() => {})
    .finally(() => process.exit(0));
}
