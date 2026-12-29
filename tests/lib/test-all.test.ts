import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-test-all-')));
  for (const dir of ['scripts', 'bin', 'logs']) fs.mkdirSync(path.join(root, dir));
  fs.copyFileSync(path.resolve(import.meta.dir, '../../scripts/test-all.sh'), path.join(root, 'scripts/test-all.sh'));
  for (const slug of [
    'hermitd', 'hermitd-feed', 'hermitd-connector', 'hermitd-relay',
    'hermitd-dev', 'hermitd-scribe', 'hermitd-laravel-forge',
  ]) {
    const dir = path.join(root, 'plugins', slug, 'tests');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run-all.sh'), `pwd > "$TEST_RUNNER_ROOT/${slug}-cwd"\n`);
  }
  fs.writeFileSync(path.join(root, 'bin/bun'), `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const root = process.env.TEST_RUNNER_ROOT;
if (process.argv[2] === '-e') {
  const cores = Number(process.env.TEST_CORES ?? 12);
  const later = path.join(root, 'free-after-wait');
  const bytes = Number(fs.existsSync(later) ? fs.readFileSync(later, 'utf8') : process.env.TEST_FREE ?? 4 * 1024 ** 3);
  console.log(cores, bytes);
  process.exit(0);
}
const slug = path.basename(process.cwd());
if (process.cwd() !== root) fs.writeFileSync(path.join(root, \`\${slug}-args.json\`), JSON.stringify(process.argv.slice(2)));
if (slug === 'hermitd') {
  fs.writeFileSync(path.join(root, 'core-started'), '');
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(path.join(root, 'release-core')) && Date.now() < deadline) await Bun.sleep(10);
  if (!fs.existsSync(path.join(root, 'release-core'))) process.exit(1);
}
if (process.cwd() === root) {
  fs.writeFileSync(path.join(root, 'root-args.json'), JSON.stringify(process.argv.slice(2)));
  if (process.env.TEST_ROOT_FAIL) { console.error('root failure'); process.exit(3); }
}
if (slug === 'hermitd-feed' && process.env.TEST_FEED_FAIL) {
  console.error('original failure detail');
  for (let i = 0; i < 30; i++) console.log('later output');
  process.exit(7);
}
`, { mode: 0o755 });
  return root;
}

function run(root: string, env: Record<string, string> = {}, args: string[] = []) {
  const proc = Bun.spawn(['bash', 'scripts/test-all.sh', ...args], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
      TMPDIR: path.join(root, 'logs'),
      TEST_RUNNER_ROOT: root,
      HERMIT_TEST_SLOT_DIR: path.join(root, 'slots'),
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let stdout = '';
  const output = (async () => {
    for await (const chunk of proc.stdout) stdout += Buffer.from(chunk).toString();
  })();
  const stderr = new Response(proc.stderr).text();
  return { proc, output, stderr, stdout: () => stdout };
}

async function finish(r: ReturnType<typeof run>, root: string) {
  fs.writeFileSync(path.join(root, 'release-core'), '');
  await Promise.all([r.proc.exited, r.output, r.stderr]);
  fs.rmSync(root, { recursive: true, force: true });
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await Bun.sleep(10);
}

const exists = (root: string, file: string) => fs.existsSync(path.join(root, file));
const json = (root: string, file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

test('runs one suite at a time while core is held, then includes shared root tests', async () => {
  const root = fixture();
  const r = run(root);
  try {
    await until(() => exists(root, 'core-started'));
    await Bun.sleep(300);
    expect(exists(root, 'hermitd-feed-args.json')).toBe(false);
    expect(r.stdout()).not.toMatch(/PASS/);
    fs.writeFileSync(path.join(root, 'release-core'), '');
    expect(await r.proc.exited).toBe(0);
    await r.output;
    expect(r.stdout()).toMatch(/hermitd-feed\s+PASS/);
    expect(r.stdout()).toMatch(/root\s+PASS/);
    expect(json(root, 'hermitd-args.json')).toEqual(['test', '--parallel=8', '--max-concurrency=2', '--timeout=45000']);
    expect(json(root, 'hermitd-feed-args.json')).toEqual(['test', '--timeout=45000']);
    expect(json(root, 'hermitd-relay-args.json')).toEqual(['test', '--parallel=4', '--timeout=45000']);
    expect(json(root, 'root-args.json')).toEqual(['test', '--timeout=45000', 'tests/cross-plugin/', 'tests/lib/']);
    expect(fs.readdirSync(path.join(root, 'logs'))).toEqual([]);
  } finally {
    await finish(r, root);
  }
});

test('selected slugs run only those suites; a run-all suite runs in its plugin dir', async () => {
  const root = fixture();
  const r = run(root, {}, ['hermitd-feed', 'hermitd-dev']);
  try {
    expect(await r.proc.exited).toBe(0);
    await r.output;
    expect(exists(root, 'hermitd-feed-args.json')).toBe(true);
    expect(exists(root, 'hermitd-args.json')).toBe(false);
    expect(exists(root, 'root-args.json')).toBe(false);
    expect(fs.readFileSync(path.join(root, 'hermitd-dev-cwd'), 'utf8').trim()).toBe(path.join(root, 'plugins/hermitd-dev'));
    expect(exists(root, 'hermitd-scribe-cwd')).toBe(false);
  } finally {
    await finish(r, root);
  }
});

test('args after -- reach the one bun suite verbatim, after the defaults', async () => {
  const root = fixture();
  const r = run(root, {}, ['hermitd-feed', '--', 'tests/a b.test.ts', '-t', 'x y']);
  try {
    expect(await r.proc.exited).toBe(0);
    expect(json(root, 'hermitd-feed-args.json')).toEqual(['test', '--timeout=45000', 'tests/a b.test.ts', '-t', 'x y']);
  } finally {
    await finish(r, root);
  }
});

for (const args of [['nope'], ['hermitd-feed', 'hermitd-feed'], ['hermitd', 'hermitd-feed', '--', 'x'], ['hermitd-dev', '--', 'x'], ['root', '--', 'x'], ['--', 'x']]) {
  test(`usage error: ${args.join(' ')}`, async () => {
    const root = fixture();
    const r = run(root, {}, args);
    try {
      expect(await r.proc.exited).toBe(1);
      expect(await r.stderr).toContain('usage: bun run test');
      expect(fs.readdirSync(root).filter(f => f.endsWith('-args.json'))).toEqual([]);
    } finally {
      await finish(r, root);
    }
  });
}

test('a single suite streams its output and exits with its own status', async () => {
  const root = fixture();
  const r = run(root, { TEST_FEED_FAIL: '1' }, ['hermitd-feed']);
  try {
    expect(await r.proc.exited).toBe(7);
    await r.output;
    expect(r.stdout()).toContain('later output');
    expect(r.stdout()).not.toMatch(/PLUGIN\s+RESULT/);
    expect(fs.readdirSync(path.join(root, 'slots'))).toEqual([]);
  } finally {
    await finish(r, root);
  }
});

test('one failing relay file fails the parallel suite, and its error stays readable', async () => {
  const root = fixture();
  const tests = path.join(root, 'plugins/hermitd-relay/tests');
  fs.writeFileSync(path.join(root, 'bin/bun'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
  fs.writeFileSync(path.join(tests, 'good.test.ts'), "import { expect, test } from 'bun:test';\ntest('holds', () => expect(1).toBe(1));\n");
  fs.writeFileSync(path.join(tests, 'bad.test.ts'), "import { expect, test } from 'bun:test';\ntest('breaks', () => expect('relay said this').toBe('relay said that'));\n");
  const r = run(root, {}, ['hermitd-relay']);
  try {
    expect(await r.proc.exited).toBe(1);
    const output = Bun.stripANSI(await r.stderr);
    expect(output).toContain('tests/bad.test.ts:');
    expect(output).toContain('Received: "relay said this"');
    expect(output).toMatch(/(\(fail\)|✗) breaks/); // Bun prints the mark when color is on.
    expect(output).toMatch(/1 pass\n\s*1 fail/);
  } finally {
    await finish(r, root);
  }
});

test.each([
  [12, 2048, 8, 2],
  [12, 2047, 4, 2],
  [4, 4096, 4, 4],
  [4, 1024, 4, 2],
  [2, 512, 2, 2],
])('core budget on %i cores with %i MiB available', async (cores, mib, workers, concurrency) => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'release-core'), '');
  const r = run(root, { TEST_CORES: String(cores), TEST_FREE: String(mib * 1024 ** 2) }, ['hermitd']);
  try {
    expect(await r.proc.exited).toBe(0);
    expect(json(root, 'hermitd-args.json')).toEqual([
      'test', `--parallel=${workers}`, `--max-concurrency=${concurrency}`, '--timeout=45000',
    ]);
  } finally {
    await finish(r, root);
  }
});

test('a second unfiltered run waits for the only slot; a focused run does not', async () => {
  const root = fixture();
  const env = { TEST_CORES: '12' };
  const holder = run(root, env, ['hermitd']);
  // The waiter starts once the holder has the slot, so it cannot take it first.
  await until(() => exists(root, 'core-started'));
  const waiter = run(root, env, ['hermitd-feed', '--', '--only-failures', '--timeout=60000']);
  try {
    await until(() => waiter.stdout().includes('waiting for a test slot'));
    expect(waiter.stdout()).toContain('waiting for a test slot (1 in use)');
    expect(exists(root, 'hermitd-feed-args.json')).toBe(false);
    for (const args of [['tests/x.test.ts'], ['-t', 'test name'], ['-tname'], ['--changed']]) {
      const focused = run(root, env, ['hermitd-connector', '--', ...args]);
      expect(await focused.proc.exited).toBe(0);
      await focused.output;
    }
    expect(waiter.proc.exitCode).toBeNull();
    fs.writeFileSync(path.join(root, 'release-core'), '');
    expect(await holder.proc.exited).toBe(0);
    expect(await waiter.proc.exited).toBe(0);
    expect(exists(root, 'hermitd-feed-args.json')).toBe(true);
    expect(fs.readdirSync(path.join(root, 'slots'))).toEqual([]);
  } finally {
    await finish(waiter, root);
    await Promise.all([holder.proc.exited, holder.output, holder.stderr]);
  }
});

test.each([
  [['--path-ignore-patterns=tests/slow.test.ts']],
  [['--path-ignore-patterns', 'tests/slow.test.ts']],
])('excluding a file still queues, and memory is read again after the wait: %j', async (args) => {
  const root = fixture();
  const holder = run(root, {}, ['hermitd']);
  await until(() => exists(root, 'core-started'));
  const waiter = run(root, {}, ['hermitd', '--', ...args]);
  try {
    await until(() => waiter.stdout().includes('waiting for a test slot'));
    expect(waiter.stdout()).toContain('waiting for a test slot');
    fs.writeFileSync(path.join(root, 'free-after-wait'), String(1024 ** 3));
    fs.writeFileSync(path.join(root, 'release-core'), '');
    expect(await holder.proc.exited).toBe(0);
    expect(await waiter.proc.exited).toBe(0);
    expect(json(root, 'hermitd-args.json')).toEqual([
      'test', '--parallel=4', '--max-concurrency=2', '--timeout=45000', ...args,
    ]);
  } finally {
    fs.writeFileSync(path.join(root, 'release-core'), '');
    await Promise.all([holder.proc.exited, holder.output, holder.stderr]);
    await finish(waiter, root);
  }
});

test('a waiting run takes a second slot once memory allows one', async () => {
  const root = fixture();
  const env = { TEST_CORES: '24', TEST_FREE: String(1024 ** 3) };
  const holder = run(root, env, ['hermitd']);
  await until(() => exists(root, 'core-started'));
  const waiter = run(root, env, ['hermitd-feed']);
  try {
    await until(() => waiter.stdout().includes('waiting for a test slot'));
    fs.writeFileSync(path.join(root, 'free-after-wait'), String(4 * 1024 ** 3));
    await until(() => exists(root, 'hermitd-feed-args.json'));
    expect(exists(root, 'hermitd-feed-args.json')).toBe(true);
    expect(holder.proc.exitCode).toBeNull();
  } finally {
    fs.writeFileSync(path.join(root, 'release-core'), '');
    await Promise.all([holder.proc.exited, holder.output, holder.stderr]);
    await finish(waiter, root);
  }
});

test('a released slot is claimed after a short sleep without waiting out the dead-holder interval', async () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, 'slots'));
  fs.symlinkSync(String(process.pid), path.join(root, 'slots/1'));
  // Release the slot on the first sleep so the assertion needs no wall clock.
  fs.writeFileSync(path.join(root, 'bin/sleep'), `#!/bin/sh
echo "$1" >> "$TEST_RUNNER_ROOT/sleeps"
rm -f "$TEST_RUNNER_ROOT/slots/1"
`, { mode: 0o755 });
  const r = run(root, {}, ['hermitd-feed']);
  try {
    expect(await r.proc.exited).toBe(0);
    expect(fs.readFileSync(path.join(root, 'sleeps'), 'utf8').trim()).toBe('0.1');
    expect(exists(root, 'hermitd-feed-args.json')).toBe(true);
    expect(fs.readdirSync(path.join(root, 'slots'))).toEqual([]);
  } finally {
    await finish(r, root);
  }
});

test('a waiting run recovers when the slot dir is removed', async () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, 'slots'));
  fs.symlinkSync(String(process.pid), path.join(root, 'slots/1'));
  fs.writeFileSync(path.join(root, 'bin/sleep'), `#!/bin/sh
rm -r "$TEST_RUNNER_ROOT/slots"
`, { mode: 0o755 });
  const r = run(root, {}, ['hermitd-feed']);
  try {
    await until(() => r.proc.exitCode !== null);
    expect(r.proc.exitCode).toBe(0);
    expect(exists(root, 'hermitd-feed-args.json')).toBe(true);
    expect(fs.readdirSync(path.join(root, 'slots'))).toEqual([]);
  } finally {
    r.proc.kill();
    await finish(r, root);
  }
});

test('a slot held by a dead PID is reclaimed', async () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, 'slots'));
  const dead = Bun.spawnSync(['true']).pid;
  fs.symlinkSync(String(dead), path.join(root, 'slots/1'));
  const r = run(root, { TEST_CORES: '12' }, ['hermitd-feed']);
  try {
    expect(await r.proc.exited).toBe(0);
    await r.output;
    expect(r.stdout()).not.toContain('waiting for a test slot');
    expect(fs.readdirSync(path.join(root, 'slots'))).toEqual([]);
  } finally {
    await finish(r, root);
  }
});

test('an unavailable slot dir runs without a slot', async () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'not-a-dir'), '');
  const r = run(root, { HERMIT_TEST_SLOT_DIR: path.join(root, 'not-a-dir/slots') }, ['hermitd-feed']);
  try {
    expect(await r.proc.exited).toBe(0);
    await r.output;
    expect(r.stdout()).toContain('running without a slot');
    expect(exists(root, 'hermitd-feed-args.json')).toBe(true);
  } finally {
    await finish(r, root);
  }
});

test('a fast plugin failure and root failure remain failures and retain complete logs', async () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'release-core'), '');
  const r = run(root, { TEST_FEED_FAIL: '1', TEST_ROOT_FAIL: '1' });
  try {
    expect(await r.proc.exited).toBe(1);
    await r.output;
    expect(r.stdout()).toMatch(/hermitd-feed\s+FAIL/);
    expect(r.stdout()).toMatch(/root\s+FAIL/);
    const logs = r.stdout().match(/Full test logs: (.+)/)![1];
    expect(fs.readFileSync(path.join(logs, 'hermitd-feed.log'), 'utf8')).toContain('original failure detail');
    expect(fs.readFileSync(path.join(logs, 'root.log'), 'utf8')).toContain('root failure');
  } finally {
    await Promise.all([r.proc.exited, r.output, r.stderr]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('core worker count survives FORCE_COLOR as a bare integer', async () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'release-core'), '');
  const r = run(root, { FORCE_COLOR: '3' });
  try {
    expect(await r.proc.exited).toBe(0);
    await r.output;
    const args: string[] = json(root, 'hermitd-args.json');
    expect(args).toContain('--parallel=8');
  } finally {
    await Promise.all([r.proc.exited, r.output, r.stderr]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
