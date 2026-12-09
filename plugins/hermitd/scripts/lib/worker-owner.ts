// A cheap pre-check for the worker hand-back: scans task files as text for an `owner: worker:<id>`
// line, so a hook for a subagent that owns no record loads neither the task library nor any record.
// Imports only `fs` and `path` on purpose.
import fs from 'node:fs';
import path from 'node:path';

/** Some task file names a worker owner: the one with this agent id, or any worker when it is omitted. */
export function workerOwnsTask(dir: string, agentId?: string): boolean {
  const line = agentId === undefined ? '\nowner: worker:' : `\nowner: worker:${agentId}\n`;
  const visit = (folder: string): boolean => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return false; }
    return entries.some(entry => {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) return visit(file);
      try { return entry.name.endsWith('.md') && fs.readFileSync(file, 'utf8').includes(line); } catch { return false; }
    });
  };
  return visit(path.join(dir, 'tasks'));
}
