import fs from 'node:fs';
import path from 'node:path';
import { commitPin, type PinKind } from '../../scripts/lib/script-pins';

/** Pin a fixture's script as reviewed, the way `script-save` would after a save. */
export function pinFixtureScript(project: string, rel: string, kind: PinKind = 'gate'): void {
  commitPin(path.join(project, '.hermit'), rel.split(path.sep).join('/'), fs.readFileSync(path.join(project, rel), 'utf8'), kind);
}
