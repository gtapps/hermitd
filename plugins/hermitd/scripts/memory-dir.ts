// `hermitd-run memory-dir [<project-root>]` — prints the project's auto-memory
// directory as one JSON line: {"dir": <absolute>|null, "exists": <boolean>, "reason"?: <token>}.
//
// Claude Code keys that directory off the project root with its own path-key
// scheme and honours CLAUDE_CONFIG_DIR, so every consumer that derived it in
// prose got it wrong under a worktree or a container. The weekly review and the
// backup restore recipe ask this instead.
//
// It follows Claude Code's documented settings (memoryLocation in lib/cc-compat.ts).
// `reason` is there when the memory is not saved: `dir` is then a folder outside the
// agent's own or one Git ignores, or null when Claude Code shares or renames the folder.

import fs from 'node:fs';
import path from 'node:path';

import { hermitDir, memoryLocation } from './lib/cc-compat';

export function memoryDirInfo(projectRoot: string): { dir: string | null; exists: boolean; reason?: string } {
  const memory = memoryLocation(path.join(path.resolve(projectRoot), '.hermit'));
  return { dir: memory.dir, exists: memory.dir !== null && fs.existsSync(memory.dir), ...('reason' in memory ? { reason: memory.reason } : {}) };
}

if (import.meta.main) {
  const projectRoot = process.argv[2] || path.dirname(hermitDir());
  console.log(JSON.stringify(memoryDirInfo(projectRoot)));
  process.exit(0);
}
