import fs from 'node:fs';
import path from 'node:path';
import { hermitDir, resolvedMemoryDir } from './lib/cc-compat';
import { appendJsonlLine } from './lib/append-jsonl';
import { readHookInput, OVERSIZE } from './lib/hook-input';

function deny(reason: string): void {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}
// Resolve existing ancestors too: Write may create a file or a parent directory.
function canonical(file: string): string {
  try { return fs.realpathSync(file); }
  catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(file);
    if (parent === file) throw error;
    // A dangling symlink is not an absent directory a Write may create.
    try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error('dangling_symlink'); }
    catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    return path.join(canonical(parent), path.basename(file));
  }
}
function inside(file: string, root: string): boolean {
  const relative = path.relative(root, file);
  return !!relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
}
/**
 * Why this call may not run: it would take a line changed outside the dream off its page, or change it. Records the
 * lines an allowed call adds, so the closing run can tell them from an edit someone made meanwhile.
 */
async function undoes(dir: string, file: string, tool: string, input: Record<string, any>): Promise<string | null> {
  const stateFile = path.join(dir, 'state/dream.json');
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
  if (!state?.running) return null;
  // Loaded only here: this hook runs on every Edit and Write of every session.
  const { pageLines } = await import('./dream');
  const page = path.basename(file), text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const before = pageLines(text), marked = before.filter(line => state.lines?.[page]?.[line]);
  const { old_string: from, new_string: to } = input;
  if (tool === 'Edit' && !text.includes(from)) {
    // Claude Code can still match such an Edit loosely, and what that writes cannot be told from here.
    return marked.length ? 'old_string is not on the page exactly as written. Read the page again and copy it' : null;
  }
  const next = tool === 'Write' ? String(input.content) : input.replace_all ? text.replaceAll(from, () => to) : text.replace(from, () => to);
  const after = pageLines(next), lost = marked.filter(line => !after.includes(line));
  if (lost.length) return `Changed since the last dream, so tonight these lines stay on this page exactly as they are:\n${lost.join('\n').trim()}\nMake your other changes and leave them`;
  appendJsonlLine(path.join(state.running.run_dir, 'written.jsonl'), JSON.stringify({ page, lines: after.filter(line => !before.includes(line)) }));
  return null;
}
async function main(): Promise<void> {
  // Uncapped: every Edit/Write in every session passes here, and agent_type is only
  // known after parsing, so a capped read would deny large writes outside the dream.
  const payload = await readHookInput(Number.MAX_SAFE_INTEGER);
  if (!payload || payload === OVERSIZE || typeof payload !== 'object') { deny('Cannot inspect dream write payload'); return; }
  if (typeof payload.agent_type !== 'string' || !payload.agent_type.startsWith('hermitd:dream-')) return;
  if (!['Write', 'Edit'].includes(payload.tool_name) || typeof payload.tool_input?.file_path !== 'string') { deny('Cannot inspect dream write target'); return; }
  const raw = payload.tool_input.file_path;
  if (raw.split(/[\\/]/).includes('..')) { deny('Traversal outside dream fence'); return; }
  const dir = hermitDir();
  const file = path.resolve(payload.cwd || path.dirname(dir), raw);
  if (path.basename(file).startsWith('feedback_role_')) { deny('Standing roles are outside dream writes'); return; }
  const real = canonical(file), memory = resolvedMemoryDir(dir);
  if (memory && inside(file, memory) && inside(real, canonical(memory))) return;
  const compiled = path.join(dir, 'compiled');
  if (path.dirname(file) === compiled && /^topic-[^/]+\.md$/.test(path.basename(file))
    && path.dirname(real) === path.join(canonical(dir), 'compiled') && path.basename(real) === path.basename(file)) {
    const reason = await undoes(dir, file, payload.tool_name, payload.tool_input);
    if (reason) deny(reason);
    return;
  }
  deny('Write outside dream fence');
}
if (import.meta.main) main().catch(() => deny('Cannot resolve dream write target')).finally(() => process.exit(0));
