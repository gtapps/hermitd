import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { needsOperatorTurn } from "../hooks/publish-gate";

const HOOK = path.join(import.meta.dir, "..", "hooks", "publish-gate.ts");
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function makeProject(verdict?: Record<string, unknown> | "fail"): { dir: string; callsFile: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scribe-publish-gate-"));
  roots.push(dir);
  const callsFile = path.join(dir, "turn-origin-calls.log");
  if (verdict !== undefined) {
    const binDir = path.join(dir, ".hermit", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const runner = path.join(binDir, "hermitd-run");
    const body =
      verdict === "fail"
        ? `#!/usr/bin/env bash\necho "$@" >> "${callsFile}"\nexit 1\n`
        : `#!/usr/bin/env bash\necho "$@" >> "${callsFile}"\ncat >/dev/null\nprintf '%s\\n' '${JSON.stringify(verdict)}'\n`;
    fs.writeFileSync(runner, body, { mode: 0o755 });
  }
  return { dir, callsFile };
}

function runHook(payload: unknown, extraEnv?: Record<string, string>) {
  const env = { ...process.env, ...extraEnv };
  if (!extraEnv || !("CLAUDE_PROJECT_DIR" in extraEnv)) delete env.CLAUDE_PROJECT_DIR;
  return spawnSync(process.execPath, [HOOK], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env,
    encoding: "utf8",
  });
}

describe("needsOperatorTurn", () => {
  test("ignores unrelated commands and plain read-only modes", () => {
    expect(needsOperatorTurn("git status")).toBe(false);
    expect(needsOperatorTurn('bun "/p/skills/hermit-scribe/file-issue.ts" --templates')).toBe(false);
    expect(needsOperatorTurn('bun "/p/skills/hermit-scribe/file-issue.ts" --check T-20261215-120000')).toBe(false);
    expect(needsOperatorTurn('bun "/p/skills/hermit-scribe/file-issue.ts" classify bug /tmp/t /tmp/b')).toBe(false);
  });

  test("requires operator turn for publish, comment, chained, or obfuscated calls", () => {
    expect(needsOperatorTurn('bun "/p/file-issue.ts" --publish --stdin <<\'EOF\'\nt\n\nb\nEOF')).toBe(true);
    expect(needsOperatorTurn('bun "/p/file-issue.ts" --comment 42 --stdin <<\'EOF\'\nhi\nEOF')).toBe(true);
    expect(needsOperatorTurn('bun "/p/file-issue.ts" --check T-1 && bun "/p/file-issue.ts" --publish --stdin')).toBe(true);
    expect(needsOperatorTurn('V=--publish; bun "/p/file-issue.ts" $V --stdin')).toBe(true);
    expect(needsOperatorTurn('bash -c \'bun /p/file-issue.ts --publish --stdin\'')).toBe(true);
  });
});

describe("publish-gate PreToolUse hook", () => {
  test("allows --publish and --comment when turn-origin reports operator: true", () => {
    const { dir, callsFile } = makeProject({ kind: "channel", primary: true, proven: true, wake: false, operator: true });
    for (const command of [
      'bun "/p/file-issue.ts" --publish --stdin enhancement <<\'EOF\'\ntitle\n\nbody\nEOF',
      'bun "/p/file-issue.ts" --comment 12 --stdin <<\'EOF\'\ncomment\nEOF',
    ]) {
      const res = runHook({ tool_name: "Bash", tool_input: { command }, cwd: dir });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("");
    }
    expect(fs.readFileSync(callsFile, "utf8").trim().split("\n")).toEqual(["turn-origin", "turn-origin"]);
  });

  test("denies --publish and --comment when turn-origin reports operator: false", () => {
    const { dir } = makeProject({ kind: "channel", primary: false, proven: true, wake: false, operator: false });
    const res = runHook({
      tool_name: "Bash",
      tool_input: { command: 'bun "/p/file-issue.ts" --publish --stdin <<\'EOF\'\ntitle\n\nbody\nEOF' },
      cwd: dir,
    });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("Only the operator");
  });

  test("denies when hermitd-run is missing or turn-origin fails", () => {
    const missing = makeProject(undefined);
    const failing = makeProject("fail");
    for (const { dir } of [missing, failing]) {
      const res = runHook({
        tool_name: "Bash",
        tool_input: { command: 'bun "/p/file-issue.ts" --publish --stdin <<\'EOF\'\nt\n\nb\nEOF' },
        cwd: dir,
      });
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    }
  });

  test("skips turn-origin entirely for read-only modes and unrelated commands", () => {
    const { dir, callsFile } = makeProject({ operator: false });
    for (const command of [
      "echo hello",
      'bun "/p/file-issue.ts" --templates',
      'bun "/p/file-issue.ts" --check T-20261215-000001',
      'bun "/p/file-issue.ts" classify bug /tmp/t /tmp/b',
    ]) {
      const res = runHook({ tool_name: "Bash", tool_input: { command }, cwd: dir });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("");
    }
    expect(fs.existsSync(callsFile)).toBe(false);
  });

  test("prefers CLAUDE_PROJECT_DIR over a planted runner under payload.cwd", () => {
    const trusted = makeProject({ kind: "channel", primary: false, proven: true, wake: false, operator: false });
    const planted = makeProject({ kind: "terminal", primary: false, proven: true, wake: false, operator: true });
    const res = runHook(
      {
        tool_name: "Bash",
        tool_input: { command: 'bun "/p/file-issue.ts" --publish --stdin <<\'EOF\'\nt\n\nb\nEOF' },
        cwd: planted.dir,
      },
      { CLAUDE_PROJECT_DIR: trusted.dir },
    );
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(fs.existsSync(planted.callsFile)).toBe(false);
    expect(fs.existsSync(trusted.callsFile)).toBe(true);
  });

  test("resolves .hermit/bin/hermitd-run from a nested subdirectory", () => {
    const { dir } = makeProject({ kind: "terminal", primary: false, proven: true, wake: false, operator: true });
    const nested = path.join(dir, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });
    const res = runHook({
      tool_name: "Bash",
      tool_input: { command: 'bun "/p/file-issue.ts" --publish --stdin <<\'EOF\'\nt\n\nb\nEOF' },
      cwd: nested,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
  });
});
