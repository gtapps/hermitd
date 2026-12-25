#!/usr/bin/env bun
/**
 * Upgrade step for the rename of OPERATOR.md to INSTRUCTIONS.md, which session start performs
 * (lib/instructions-file.ts). Changes nothing. Prints `OK`, or the note the upgrade report carries
 * when both files exist and only the new one is read.
 */
import { hermitDir } from './lib/cc-compat';
import { emitJson } from './lib/cli';
import { hasBothInstructions } from './lib/instructions-file';

if (hasBothInstructions(hermitDir())) {
  emitJson({
    status: 'both_exist',
    note: 'The folder .hermit has both INSTRUCTIONS.md and the older OPERATOR.md. The agent now follows only INSTRUCTIONS.md. '
      + 'Neither file was changed. Move anything still needed from OPERATOR.md into INSTRUCTIONS.md, then delete OPERATOR.md.',
  });
}
console.log('OK');
