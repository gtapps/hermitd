// Preloaded by runTyped: reports a hidden prompt printed while the terminal still echoes.
// Reading the mode at the prompt catches a wrong order every time; typed input would have to
// land in a gap of microseconds.
const write = process.stderr.write.bind(process.stderr) as (...args: unknown[]) => boolean;
process.stderr.write = (chunk: unknown, ...rest: unknown[]) => {
  if (String(chunk).endsWith('(not shown): ')) {
    const mode = Bun.spawnSync(['stty', '-a'], { stdin: 'inherit' }).stdout.toString();
    if (!/(^|\s)-echo\b/.test(mode)) write('echo is on at the prompt\n');
  }
  return write(chunk, ...rest);
};

export {};
