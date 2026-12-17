// Contract tests for the docker-security templates.
// (bun test port of test-docker-security-templates.sh)
//
// These bugs (1.0.27 → 1.0.28) escaped because template content has no
// automated assertions: tee-vs-dnsmasq PID capture, missing capabilities,
// host bind mount under rootless Docker, slow healthcheck. This suite
// pattern-matches the templates and SKILL.md to lock those regressions
// down. No Docker daemon required — pure file inspection.
//
// Usage: bun run test hermitd -- tests/docker-security-templates.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_ROOT } from './helpers/run';

const read = (...p: string[]) => fs.readFileSync(path.join(PLUGIN_ROOT, ...p), 'utf-8');

const entrypoint = read('state-templates', 'docker', 'security', 'netguard-entrypoint.sh.template');
const skill = ['SKILL.md', 'prompts.md', 'apply.md']
  .map(file => read('skills', 'docker-security', file))
  .join('\n');
const allowlist = read('state-templates', 'docker', 'security', 'dnsmasq.allowlist.template');
const docs = read('docs', 'docker-security.md');
// Step 8's verification heredoc was extracted verbatim into a static file the
// skill streams via `exec -T hermit sh -s < verify-security.sh`. The runtime
// probe assertions moved here with it.
const verify = read('state-templates', 'docker', 'security', 'verify-security.sh');

// -------------------------------------------------------
// Entrypoint: no tee-piping, no DNSMASQ_PID=$! capture
// -------------------------------------------------------
describe('netguard-entrypoint.sh.template', () => {
  test("entrypoint: no 'tee -a' (regression: bug #1 + #2 cascade)", () => {
    expect(entrypoint).not.toContain('tee -a');
  });

  test("entrypoint: no 'DNSMASQ_PID=' assignment (regression: $! captures tee)", () => {
    expect(entrypoint).not.toContain('DNSMASQ_PID=');
  });

  test("entrypoint: no '/var/log/netguard' references (regression: rootless bind mount)", () => {
    expect(entrypoint).not.toContain('/var/log/netguard');
  });

  // -------------------------------------------------------
  // Entrypoint: positive assertions
  // -------------------------------------------------------
  test('entrypoint: --log-facility=- on log-only dnsmasq line', () => {
    expect(entrypoint).toContain('dnsmasq -k --log-queries --log-facility=-');
  });

  test('entrypoint: enforce dnsmasq line logs queries to stdout', () => {
    expect(entrypoint).toContain('dnsmasq -k --log-queries --log-facility=- --conf-file');
  });

  test('entrypoint: enforce mode feeds server= names into the firewall sets', () => {
    expect(entrypoint).toContain('--nftset=$names/4#inet#firewall#allow4,6#inet#firewall#allow6');
  });

  test('entrypoint: pgrep dnsmasq used for liveness check', () => {
    expect(entrypoint).toContain('pgrep dnsmasq');
  });

  // -------------------------------------------------------
  // Entrypoint: log-only mode honors static address= records (issue #602)
  // -------------------------------------------------------
  test('entrypoint: log-only branch extracts address= lines from the allowlist', () => {
    expect(entrypoint).toContain('while IFS= read -r line || [ -n "$line" ]; do');
    expect(entrypoint).toContain('done < /etc/dnsmasq.allowlist');
  });

  test('entrypoint: log-only extraction excludes the address=/#/ catchall', () => {
    expect(entrypoint).toContain('address=/#/*) ;;');
  });

  test('entrypoint: log-only extraction forwards matched lines as --address= flags', () => {
    expect(entrypoint).toContain('set -- "$@" "--$line"');
    expect(entrypoint).toContain('--server=1.1.1.1 "$@" \\');
  });

  test('entrypoint: log-only dnsmasq launch is still followed by the pgrep hold-open guard', () => {
    const logOnlyIdx = entrypoint.indexOf('--server=1.1.1.1 "$@"');
    const pgrepIdx = entrypoint.indexOf('pgrep dnsmasq');
    expect(logOnlyIdx).toBeGreaterThan(-1);
    expect(pgrepIdx).toBeGreaterThan(logOnlyIdx);
  });
});

// -------------------------------------------------------
// SKILL.md contract assertions
// -------------------------------------------------------
describe('docker-security SKILL.md', () => {
  // cap_add / start_period moved out of the SKILL into the rendered overlay when
  // template rendering was extracted to render-security-overlay.ts — those two
  // assertions now live in tests/render-security-overlay.test.ts.

  test("SKILL.md: no 'state:/var/log/netguard' bind mount (regression: rootless)", () => {
    expect(skill).not.toContain('state:/var/log/netguard');
  });

  // Python retired from the Docker layer (bun migration WP9) — the base image
  // no longer ships python3, so no verification snippet may invoke it.
  test('SKILL.md: no python3 invocations (only the "image has no python3" note)', () => {
    const invocations = skill.split('\n').filter((l) => l.includes('python3') && !l.includes('no `python3`'));
    expect(invocations).toEqual([]);
  });

  test('SKILL.md: approval precedes the lifecycle build; the wizard never builds netguard itself', () => {
    const lifecycle = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts/hermitd-docker.sh'), 'utf8');
    expect(skill).not.toContain('build --no-cache hermit-netguard');
    expect(skill).toContain('hermitd approve');
    expect(skill).toContain('hermitd restart --build');
    expect(lifecycle).toContain('_build_netguard --no-cache');
    expect(lifecycle).toContain('_build_netguard_cached');
  });

  test('SKILL.md: the credential proxy runs through the host hermitd command, never a project wrapper', () => {
    expect(skill).toContain('hermitd credproxy');
    expect(skill).toContain('credential_proxy');
    expect(skill).not.toContain('hermitd run credproxy');
    expect(skill).toContain('hermitd restart --build');
  });
});

// -------------------------------------------------------
// verify-security.sh: the extracted Step 8 verification heredoc.
// Assertions retargeted here from the in-SKILL block.
// -------------------------------------------------------
describe('verify-security.sh', () => {
  test('verify: placeholder-free (streamed verbatim, never rendered)', () => {
    expect(verify).not.toMatch(/\{\{[A-Z][A-Z0-9_]*\}\}/);
  });

  // Hardened DNS-block verifier
  test("verify: DNS-block check uses 'timeout 2s' (catches timeout vs NXDOMAIN)", () => {
    expect(verify).toContain('timeout 2s bun -e');
  });

  test('verify: DNS-block check classifies timeout explicitly (not just grep-on-stderr)', () => {
    expect(verify).toContain('query timed out');
  });

  test('verify: uses bun for LAN/DNS checks (no nc / nslookup invocations)', () => {
    expect(verify).toContain('require("net").connect');
    expect(verify).toContain('require("dns").lookup');
    expect(verify).toContain('require("dgram").createSocket');
    // python3 appears only in the header note; assert no invocation of it.
    const py = verify.split('\n').filter((l) => l.includes('python3') && !l.includes('no python3'));
    expect(py).toEqual([]);
  });
});

// -------------------------------------------------------
// dnsmasq.allowlist.template: no-resolv + core domains
// -------------------------------------------------------
describe('dnsmasq.allowlist.template', () => {
  test('allowlist: no-resolv directive present (prevents DNS leak to resolv.conf)', () => {
    expect(allowlist).toMatch(/^no-resolv$/m);
  });

  test('allowlist: server=/claude.ai/ present (OAuth login flow)', () => {
    expect(allowlist).toContain('server=/claude.ai/');
  });

  test('allowlist: server=/claude.com/ present (OAuth login flow)', () => {
    expect(allowlist).toContain('server=/claude.com/');
  });

  test('allowlist: server=/claudeusercontent.com/ present (Claude in Chrome bridge)', () => {
    const core = allowlist.split('# --- Core hermit operation ---')[1].split('# --- Fleet-plugin contributions')[0];
    expect(core).toContain("# Claude in Chrome's bridge\nserver=/claudeusercontent.com/1.1.1.1");
    expect(allowlist.match(/^server=\/claudeusercontent\.com\//gm)).toHaveLength(1);
    expect(allowlist.trimEnd().endsWith('address=/#/')).toBe(true);
  });

  test('allowlist: documents address=/<host>/<ip> as a static pin (issue #602)', () => {
    expect(allowlist).toContain('address=/<host>/<ip>');
  });
});

// -------------------------------------------------------
// SKILL.md + docs: tune instruction rebuilds the netguard image and bounces both
// services (restart --build runs down + up), never restarts hermit-netguard alone
// -------------------------------------------------------
describe('tune instruction (SKILL.md + docs)', () => {
  test("SKILL.md: tune instruction uses 'hermitd restart --build'", () => {
    expect(skill).toContain('hermitd restart --build');
  });

  test('docs/docker-security.md: tune instruction uses restart --build', () => {
    expect(docs).toContain('hermitd restart --build');
  });

  test("docs/docker-security.md: no stale 'restart hermit-netguard' instruction in tune section", () => {
    expect(docs).not.toContain('restart hermit-netguard');
  });

  test("docs/docker-security.md: no longer recommends extra_hosts as a workaround (issue #602 — Docker rejects it under network_mode: service:)", () => {
    expect(docs).not.toContain('Use `extra_hosts` on the `hermit` service in your compose file instead');
  });

  test('docs/docker-security.md: no python3 in the verify block (Python retired from image)', () => {
    expect(docs).not.toContain('python3');
  });
});
