import fs from 'node:fs';
import path from 'node:path';
import { cmpSemver } from './semver';

export function docker(args: string[], timeout = 20_000) {
  const result = Bun.spawnSync(['docker', ...args], { timeout, stderr: 'pipe' });
  if (result.exitedDueToTimeout) throw new Error(`Docker command timed out after ${timeout / 1000} seconds`);
  const stdout = result.stdout.toString().trim();
  const output = [stdout, result.stderr.toString().trim()].filter(Boolean).join('\n');
  return { exitCode: result.exitCode, stdout, output };
}

function read(args: string[]) {
  const r = docker(args);
  if (r.exitCode !== 0) throw new Error(r.output.slice(0, 300) || 'Docker inspection failed');
  return r.stdout;
}

export function probe(image: string, command: string, mounts: string[] = []) {
  const name = `hermitd-probe-${crypto.randomUUID()}`;
  let result;
  try {
    result = docker(['run', '--rm', '--name', name, '--pull', 'never', '--network', 'none',
      ...mounts, '--entrypoint', 'sh', image, '-c', command], Number(process.env.HERMIT_DOCKER_PROBE_TIMEOUT_MS) || 20_000);
  } catch (error) {
    // A client timeout leaves the probe container running.
    Bun.spawnSync(['docker', 'rm', '-f', name], { timeout: 20_000, stdout: 'ignore', stderr: 'ignore' });
    throw error;
  }
  if (result.exitCode === 125 || result.exitCode === null) throw new Error(`${mounts.length ? 'Core metadata probe' : command}: ${result.output.slice(0, 300)}`);
  return result;
}

function meetsFloor(version: string, minimum: string) {
  return /^\d+\.\d+\.\d+/.test(version) && /^\d+\.\d+\.\d+/.test(minimum) && cmpSemver(version, minimum) >= 0;
}

const root = path.resolve(import.meta.dir, '../..');
const configDir = '/home/claude/.claude';

export function deployedMount(cid: string) {
  const target = read(['inspect', '--format',
    '{{range .Config.Env}}{{if eq (index (split . "=") 0) "CLAUDE_CONFIG_DIR"}}{{println .}}{{end}}{{end}}', cid])
    .replace(/^CLAUDE_CONFIG_DIR=/, '') || configDir;
  const mounts = JSON.parse(read(['inspect', '--format', '{{json .Mounts}}', cid]));
  const mount = mounts.find((m: { Destination: string }) => m.Destination === target);
  return configMount(mount?.Type, mount?.Name ?? mount?.Source);
}

function configMount(type: string, source: string) {
  if (!source || source.includes(',') || !['bind', 'volume'].includes(type)) throw new Error('Cannot identify the Docker config mount');
  return ['--mount', `type=${type},src=${source},dst=/config,readonly${type === 'volume' ? ',volume-nocopy' : ''}`];
}

// Mirror docker-entrypoint's preferred root and hermitd-run's unique marketplace fallback.
// Only read manifests. An interrupted first install may have installed other plugins already.
export const readStartupMeta = `set -e
cd /config
core=""
for dir in plugins/marketplaces/*/plugins/*; do
  manifest="$dir/.claude-plugin/plugin.json"
  [ -f "$manifest" ] || continue
  [ -r "$manifest" ] || exit 1
  name=$(grep -o '"name"[^,]*' "$manifest" | head -1 | cut -d'"' -f4)
  [ "$name" = hermitd ] || continue
  if [ "$dir" = plugins/marketplaces/hermitd/plugins/hermitd ]; then
    core="$dir"
    break
  fi
  [ -d "$dir/scripts" ] || continue
  if [ -n "$core" ]; then core=ambiguous; else core="$dir"; fi
done
if [ -n "$core" ]; then
  [ "$core" != ambiguous ] || exit 1
  cat "$core/.claude-plugin/hermit-meta.json"
else
  if [ -e plugins/installed_plugins.json ]; then
    [ -r plugins/installed_plugins.json ] || exit 1
    if grep -q '"hermitd@' plugins/installed_plugins.json; then exit 1; fi
  fi
  echo empty
fi`;

// The entrypoint launches the marketplace copy even when the last applied version differs.
export function runtimeProblem(image: string, version: string, mount: string[] | null, pending = '') {
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error('Cannot determine the image Bun version');
  let meta: string | undefined;
  if (mount) {
    const result = probe(image, readStartupMeta, mount);
    if (result.exitCode !== 0) throw new Error('Cannot read the startup core Bun minimum from the config volume');
    if (result.stdout !== 'empty') meta = result.stdout;
  }
  // No core installed yet. Use the bootstrap renderer’s floor.
  meta ??= fs.readFileSync(path.join(root, '.claude-plugin/hermit-meta.json'), 'utf8');
  let minimum = JSON.parse(meta).required_bun_version?.replace(/^[>=\s]+/, '').trim();
  if (!/^\d+\.\d+\.\d+/.test(minimum)) throw new Error('Cannot determine the startup core Bun minimum');
  if (pending && !meetsFloor(minimum, pending)) {
    if (!/^\d+\.\d+\.\d+/.test(pending)) throw new Error('Invalid pending core Bun minimum');
    minimum = pending;
  }
  if (meetsFloor(version, minimum)) return null;
  const template = fs.readFileSync(path.join(root, 'state-templates/docker/Dockerfile.hermit.template'), 'utf8');
  const pin = template.match(/^ARG BUN_VERSION=(\S+)/m)?.[1];
  const rebuild = !!pin && meetsFloor(pin, minimum);
  const reason = rebuild ? 'Check any custom Dockerfile and docker-build.hermit-local.sh.'
    : `The host renderer pins Bun ${pin ?? 'unknown'}. Update the host core used by this CLI first.`;
  const diagnosis = `Image Bun ${version} is below required ${minimum}. ${reason}`;
  return { rebuild, diagnosis, detail: `${diagnosis} Run "hermitd approve" to render and review changes, then "hermitd start --build" to rebuild and verify.` };
}

if (import.meta.main) {
  try {
    const config = JSON.parse(await Bun.stdin.text());
    const service = config.services.hermit;
    const ref = service.image || `${config.name}-hermit`;
    const inspect = docker(['image', 'inspect', '--format', '{{.Id}}', ref]);
    if (inspect.exitCode !== 0 && service.build && /no such image/i.test(inspect.output)) process.exit(3);
    const image = inspect.stdout;
    if (inspect.exitCode !== 0 || !/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error(`Cannot resolve image ${ref}`);
    const target = service.environment?.CLAUDE_CONFIG_DIR || configDir;
    const volume = service.volumes?.find((v: { target: string }) => v.target === target);
    const source = volume?.type === 'volume' ? config.volumes[volume.source].name : volume?.source;
    let mount: string[] | null = configMount(volume?.type, source);
    if (volume.type === 'volume' && !read(['volume', 'ls', '--format', '{{.Name}}']).split('\n').includes(source)) mount = null;
    const bun = probe(image, 'bun --version');
    if (bun.exitCode !== 0) throw new Error('Cannot run Bun in the candidate image. Run "hermitd start --build".');
    const problem = runtimeProblem(image, bun.stdout, mount, process.argv[2]);
    if (problem) {
      console.error('[hermit]', problem.detail);
      process.exit(2);
    }
    console.log(image);
  } catch (error) {
    console.error('[hermit] Docker startup blocked.', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
