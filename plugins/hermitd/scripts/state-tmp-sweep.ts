import fs from 'node:fs';
import path from 'node:path';
import { assertStateDir } from './lib/cc-compat';
import { printJson } from './lib/cli';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function sweep(): void {
  const [root, flag, ...extra] = process.argv.slice(2);
  if (!root || (flag !== undefined && flag !== '--check') || extra.length > 0) {
    printJson({ error: 'usage' });
    return;
  }
  const hermit = assertStateDir(root);
  if (!hermit) {
    printJson({ error: 'foreign_state_dir' });
    return;
  }
  const check = flag === '--check';
  const state = path.join(hermit, 'state');
  const cutoff = Date.now() - ONE_DAY_MS;
  let count = 0;
  try {
    if (fs.lstatSync(hermit).isDirectory() && fs.lstatSync(state).isDirectory()) {
      for (const name of fs.readdirSync(state)) {
        if (!name.endsWith('.tmp')) continue;
        const file = path.join(state, name);
        const info = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!info?.isFile() || info.size !== 0 || info.mtimeMs >= cutoff) continue;
        if (!check) fs.unlinkSync(file);
        count++;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      printJson({ error: 'sweep_failed' });
      return;
    }
  }
  if (!check) printJson({ status: 'done', removed: count });
  else if (count > 0) printJson({ status: 'pending', count });
  else process.stdout.write('OK\n');
}

sweep();
