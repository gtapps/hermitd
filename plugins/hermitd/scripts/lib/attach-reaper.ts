// Ends one Docker attach's tmux client after the host side of that attach exits.
// Docker keeps an exec's process running when its client disconnects, so without this
// a closed terminal leaves the client attached inside the container.
// Usage: attach-reaper.ts <host-pid> <container-id> <attach-id>
// It returns at once and watches from a detached copy in its own session, so a kill of
// the terminal's process group does not reach it. Bun's detached spawn calls setsid().
import { pidAlive, procStartOf } from './lockfile';

// Runs inside the container: SIGHUP only the process whose environment carries this
// attach id, which is the exec'd tmux client.
const CLEANUP = 'for e in /proc/[0-9]*/environ; do grep -qzx "HERMIT_ATTACH_ID=$1" "$e" 2>/dev/null '
  + '&& p="${e%/environ}" && kill -HUP "${p#/proc/}"; done; exit 0';

const [pid, container, id, mode, start = procStartOf(Number(pid)) ?? ''] = process.argv.slice(2);
if (!/^[1-9][0-9]*$/.test(pid ?? '') || !/^[0-9a-f]{12,64}$/.test(container ?? '') || !/^[0-9a-f]{16}$/.test(id ?? '')) {
  console.log(JSON.stringify({ error: 'invalid_arguments' }));
  process.exit(1);
}
if (mode !== 'watch') {
  // The start time rides along so a recycled pid does not keep the watch going.
  Bun.spawn([process.execPath, import.meta.path, pid, container, id, 'watch', start], { detached: true, stdio: ['ignore', 'ignore', 'ignore'] }).unref();
} else {
  while (pidAlive(Number(pid)) && (procStartOf(Number(pid)) ?? '') === start) await Bun.sleep(1000);
  Bun.spawnSync(['docker', 'exec', container, 'sh', '-c', CLEANUP, 'sh', id], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 10_000 });
}
