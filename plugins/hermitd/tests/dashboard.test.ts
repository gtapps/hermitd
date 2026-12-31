// bun test for scripts/lib/dashboard.ts — dashboard renderer.
// Usage: bun run test hermitd -- tests/dashboard.test.ts   (from the repo root)

import { markAsked } from './helpers/tasks';
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { mutateTask } from '../scripts/lib/tasks';
import { loadDashboardState, renderDashboard, mdToHtml, escapeHtml, proposalDetails } from '../scripts/lib/dashboard';
import { upgraded } from './helpers/access';

// ---------- fixture scaffolding ----------

function makeHermitDir(): { hermitDir: string; cleanup(): void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-dashboard-'));
  const hermitDir = path.join(root, '.hermit');
  fs.mkdirSync(path.join(hermitDir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(hermitDir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(hermitDir, 'proposals'), { recursive: true });
  fs.mkdirSync(path.join(hermitDir, 'compiled'), { recursive: true });
  writeJson(hermitDir, 'config.json', upgraded({}));
  return { hermitDir, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } };
}

function withHermitDir(fn: (hermitDir: string) => void) {
  return () => {
    const h = makeHermitDir();
    try { fn(h.hermitDir); } finally { h.cleanup(); }
  };
}

function writeJson(hermitDir: string, rel: string, data: unknown): void {
  fs.writeFileSync(path.join(hermitDir, rel), JSON.stringify(data, null, 2));
}

// "Today" cost is sourced from cost-index.json's timezone-aware daily bucket.
const TODAY_UTC = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format(new Date());
function writeTodayCost(hermitDir: string, cost: number, tokens: number): void {
  // version must match cost-log.ts's INDEX_VERSION; readCostIndex null-gates on it.
  writeJson(hermitDir, 'state/cost-index.json', { version: 4, by_date: { [TODAY_UTC]: { cost, tokens, session_ids: [] } } });
}

// A shared-liveness signal is just a fresh mtime on one of liveness.ts's watched
// files; `state/.heartbeat` is the simplest of the set. ageSecs backdates it.
function writeLivenessFile(hermitDir: string, ageSecs: number): void {
  const file = path.join(hermitDir, 'state', '.heartbeat');
  fs.writeFileSync(file, '');
  const stamp = new Date(Date.now() - ageSecs * 1000);
  fs.utimesSync(file, stamp, stamp);
}

function writeProposal(hermitDir: string, file: string, fm: Record<string, string>, body: string): void {
  const yaml = Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n');
  fs.writeFileSync(path.join(hermitDir, 'proposals', file), `---\n${yaml}\n---\n${body}\n`);
}

function writeStaleIndex(hermitDir: string, rows: Array<{ id: string; file: string; title: string }>): void {
  writeJson(hermitDir, 'state/proposals-index.json', {
    updated: '2026-07-12T10:00:00Z',
    count: rows.length,
    counts: { proposed: rows.length },
    proposals: rows.map(r => ({
      id: r.id, file: r.file, status: 'proposed', source: 'manual', category: null,
      title: r.title, created: '2026-07-12T10:00:00Z', session: null,
      responded: false, accepted_date: null, resolved_date: null, tags: [],
      self_eval_key: null, unparseable: false,
    })),
  });
}

function writeWeekly(hermitDir: string, week: string, fm: Record<string, string>, body: string): void {
  const yaml = Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n');
  fs.writeFileSync(path.join(hermitDir, 'compiled', `review-weekly-${week}.md`), `---\n${yaml}\n---\n${body}\n`);
}

function writeLastBrief(hermitDir: string, kind: string, text: string, generatedAt = '2026-07-05T08:00:00Z'): void {
  writeJson(hermitDir, 'state/last-brief.json', { kind, text, generated_at: generatedAt });
}

function writeCompiledDoc(hermitDir: string, file: string, fm: Record<string, string> | null, body: string): void {
  const content = fm
    ? `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n${body}\n`
    : `${body}\n`;
  fs.writeFileSync(path.join(hermitDir, 'compiled', file), content);
}

// ---------- mdToHtml ----------

describe('mdToHtml', () => {
  test('renders headings, bold, italic, inline code, and links', () => {
    const html = mdToHtml('# Title\n\nSome **bold** and *italic* and `code` and a [link](https://example.com).');
    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">link</a>');
  });

  test('handles multiple inline code spans in one paragraph', () => {
    const html = mdToHtml('Compare `alpha` against `beta` and `gamma`.');
    expect(html).toContain('<code>alpha</code>');
    expect(html).toContain('<code>beta</code>');
    expect(html).toContain('<code>gamma</code>');
  });

  test('renders unordered lists', () => {
    const html = mdToHtml('- one\n- two\n- three');
    expect(html).toBe('<ul><li>one</li><li>two</li><li>three</li></ul>');
  });

  test('renders fenced code blocks with escaped content', () => {
    const html = mdToHtml('```\nconst x = 1 < 2;\n```');
    expect(html).toContain('<pre><code>const x = 1 &lt; 2;</code></pre>');
  });

  test('drops javascript: scheme links but keeps the label', () => {
    const html = mdToHtml('[click me](javascript:alert(1))');
    expect(html).not.toContain('<a ');
    expect(html).toContain('click me');
  });

  test('escapes raw HTML in proposal text', () => {
    const html = mdToHtml('<script>alert(1)</script> and & ampersand');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp; ampersand');
  });
});

describe('escapeHtml', () => {
  test('escapes the five HTML-significant characters', () => {
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });
});

// ---------- loadDashboardState ----------

const LAB_CHAT = { discord: { enabled: true, default_chat_id: 'HOME', maintainer_channel_id: 'LAB', operators: ['BOSS'] } };

describe('loadDashboardState', () => {
  test('degrades to placeholders when all state files are missing', withHermitDir((hermitDir) => {
    const state = loadDashboardState(hermitDir);
    expect(state.agent_name).toBe('Hermit');
    expect(state.execution_state).toBe('unknown');
    expect(state.alive_now).toBe(false); // no liveness files -> unknown, never "alive"
    expect(state.today_cost_usd).toBe(0);
    expect(state.today_tokens).toBe(0);
    expect(state.alerts).toEqual([]);
    expect(state.waiting).toEqual([]);
    expect(state.weekly).toBeNull();
  }));

  test('reads agent name, session state, cost, and alerts', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'config.json', upgraded({ agent_name: 'shelly' }));
    writeJson(hermitDir, 'state/execution.json', { state: 'in_flight', at: new Date().toISOString() });
    writeTodayCost(hermitDir, 0.42, 125000);
    writeJson(hermitDir, 'state/alert-state.json', {
      alerts: { 'budget-daily': { message: 'Daily budget at 92%', timestamp: '2026-07-05T08:00:00Z' } },
      self_eval: {}, total_ticks: 1, last_digest_date: null,
    });

    const state = loadDashboardState(hermitDir);
    expect(state.agent_name).toBe('shelly');
    expect(state.execution_state).toBe('in_flight');
    expect(state.today_cost_usd).toBe(0.42);
    expect(state.today_tokens).toBe(125000);
    expect(state.alerts).toHaveLength(1);
    expect(state.alerts[0].message).toBe('Daily budget at 92%');
  }));

  test('alive_now is true when a shared liveness file is fresh', withHermitDir((hermitDir) => {
    writeLivenessFile(hermitDir, 0); // written now: never below the boot floor, even on a just-booted CI runner
    const state = loadDashboardState(hermitDir);
    expect(state.alive_now).toBe(true);
  }));

  test('alive_now is false when the shared liveness file is stale', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'state/execution.json', { state: 'idle', at: new Date().toISOString() });
    writeLivenessFile(hermitDir, 900); // past the 600s freshness threshold
    const state = loadDashboardState(hermitDir);
    expect(state.alive_now).toBe(false); // stale proves nothing, never "alive"
  }));

  test('skips suppressed alerts and reads a readable message for message-less budget alerts', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'state/alert-state.json', {
      alerts: {
        'budget-breach:daily:2026-07-05': { kind: 'budget', level: 'breach', period: 'daily', spend: 5.2, cap: 5, notified: true, ts: '2026-07-05T08:00:00Z' },
        'telemetry-export-failed': { message: 'telemetry export failing', count: 9, suppressed: true },
      },
      self_eval: {}, total_ticks: 1, last_digest_date: null,
    });
    const state = loadDashboardState(hermitDir);
    expect(state.alerts).toHaveLength(1); // suppressed telemetry alert excluded
    expect(state.alerts[0].message).toBe('daily budget breached ($5.20 of $5.00)');
    expect(state.alerts[0].message).not.toContain('budget-breach:daily'); // not the raw dedup key
  }));

  test('waiting is read from task records without relying on the old index', withHermitDir(hermitDir => {
    writeJson(hermitDir, 'config.json', upgraded({ channels: LAB_CHAT }));
    const { id } = mutateTask(hermitDir, 'open', undefined, { requester: 'agent', kind: 'proposal', title: 'Review configuration', done: 'Verified' }, '') as { id: string };
    writeStaleIndex(hermitDir, [{ id: 'PROP-999-old', file: 'old.md', title: 'Obsolete' }]);
    const state = loadDashboardState(hermitDir);
    expect(state.waiting).toEqual([{ id, title: 'Review configuration', authority: 'admin', purpose: 'consent', generation: 1, options: undefined, since: expect.any(String), details_html: '' }]);
    expect('proposals' in state).toBe(false);
  }));

  test('reads latest weekly review and computes deltas against the prior week', withHermitDir((hermitDir) => {
    writeWeekly(hermitDir, '2026-W26', { week: '2026-W26', total_cost_usd: '3.65' }, 'Prior body.');
    writeWeekly(hermitDir, '2026-W27', {
      week: '2026-W27', total_cost_usd: '3.20',
      proposals_created: '3', proposals_resolved: '2',
    }, '## Summary\nThis week had **14 sessions**.');

    const state = loadDashboardState(hermitDir);
    expect(state.weekly).not.toBeNull();
    expect(state.weekly!.week).toBe('2026-W27');
    expect(state.weekly!.cost_usd).toBeCloseTo(3.20, 5);
    expect(state.weekly!.prior_cost_usd).toBeCloseTo(3.65, 5);
    expect(state.weekly!.has_prior).toBe(true);
    expect(state.weekly!.body_html).toContain('<strong>14 sessions</strong>');
  }));

  test('weekly review with no prior week omits comparison fields', withHermitDir((hermitDir) => {
    writeWeekly(hermitDir, '2026-W27', { week: '2026-W27', total_cost_usd: '3.20' }, 'Body.');
    const state = loadDashboardState(hermitDir);
    expect(state.weekly!.has_prior).toBe(false);
    expect(state.weekly!.prior_cost_usd).toBeNull();
  }));

  test('last_brief is null when state/last-brief.json is absent', withHermitDir((hermitDir) => {
    const state = loadDashboardState(hermitDir);
    expect(state.last_brief).toBeNull();
  }));

  test('last_brief is null when text is blank', withHermitDir((hermitDir) => {
    writeLastBrief(hermitDir, 'morning', '   ');
    const state = loadDashboardState(hermitDir);
    expect(state.last_brief).toBeNull();
  }));

  test('reads lastBrief kind, text, and generated_at', withHermitDir((hermitDir) => {
    writeLastBrief(hermitDir, 'evening', 'Working on the artifact hub. 3 proposals resolved.', '2026-07-05T22:00:00Z');
    const state = loadDashboardState(hermitDir);
    expect(state.last_brief?.kind).toBe('evening');
    expect(state.last_brief?.text).toBe('Working on the artifact hub. 3 proposals resolved.');
    expect(state.last_brief?.generated_at).toBe('2026-07-05T22:00:00Z');
  }));

  test('compiled_index is empty when compiled/ has no docs', withHermitDir((hermitDir) => {
    const state = loadDashboardState(hermitDir);
    expect(state.compiled_index.docs).toEqual([]);
    expect(state.compiled_index.omitted).toBe(0);
  }));

  test('compiled_index excludes review-weekly files and uses frontmatter title when present', withHermitDir((hermitDir) => {
    writeWeekly(hermitDir, '2026-W27', { week: '2026-W27' }, 'body');
    writeCompiledDoc(hermitDir, 'architecture-decisions.md', { title: '"Architecture Decisions"' }, 'body');
    writeCompiledDoc(hermitDir, 'no-frontmatter-doc.md', null, 'plain body, no frontmatter');
    const state = loadDashboardState(hermitDir);
    const names = state.compiled_index.docs.map(d => d.name).sort();
    expect(names).toEqual(['architecture-decisions.md', 'no-frontmatter-doc.md']);
    expect(state.compiled_index.docs.find(d => d.name === 'architecture-decisions.md')?.title).toBe('Architecture Decisions');
    expect(state.compiled_index.docs.find(d => d.name === 'no-frontmatter-doc.md')?.title).toBe('no-frontmatter-doc.md');
  }));

  test('compiled_index caps at 100 and reports the omitted count', withHermitDir((hermitDir) => {
    for (let i = 0; i < 105; i++) {
      writeCompiledDoc(hermitDir, `doc-${String(i).padStart(3, '0')}.md`, null, 'body');
    }
    const state = loadDashboardState(hermitDir);
    expect(state.compiled_index.docs.length).toBe(100);
    expect(state.compiled_index.omitted).toBe(5);
  }));

  test('compiled_index reads type, summary, date and tags from frontmatter', withHermitDir((hermitDir) => {
    writeCompiledDoc(hermitDir, 'topic-direction.md', { title: 'Direction', type: 'topic', summary: 'Where it is going', created: '2026-10-01T21:55:00+01:00', updated: '2026-11-06T20:27:00+00:00', tags: '[market, roadmap]' }, 'body');
    writeCompiledDoc(hermitDir, 'note-old.md', { title: 'Old note', type: 'note', created: '2026-09-01', updated: 'today' }, 'body');
    const docs = loadDashboardState(hermitDir).compiled_index.docs;
    expect(docs.find(d => d.name === 'topic-direction.md')).toEqual({ name: 'topic-direction.md', title: 'Direction', type: 'topic', summary: 'Where it is going', date: '2026-11-06', tags: ['market', 'roadmap'] });
    expect(docs.find(d => d.name === 'note-old.md')).toEqual({ name: 'note-old.md', title: 'Old note', type: 'note', summary: null, date: '2026-09-01', tags: [] });
  }));

  test('a technical compiled_index lists every page not scoped to one chat', withHermitDir((hermitDir) => {
    writeCompiledDoc(hermitDir, 'topic-operator.md', { title: 'Operator', audience: 'operator' }, 'body');
    writeCompiledDoc(hermitDir, 'topic-open.md', { title: 'Open' }, 'body');
    writeCompiledDoc(hermitDir, 'topic-shared.md', { title: 'Shared', audience: 'shared' }, 'body');
    writeCompiledDoc(hermitDir, 'topic-private.md', { title: 'Private', audience: 'discord:123' }, 'body');
    const state = loadDashboardState(hermitDir);
    expect(state.compiled_index.docs.map(d => d.name).sort()).toEqual(['topic-open.md', 'topic-operator.md', 'topic-shared.md']);
    expect(renderDashboard(state).html).not.toContain('Private');
  }));

  test('compiled_index is newest-first by mtime, so a recent doc is not hidden by an alphabetically-late name', withHermitDir((hermitDir) => {
    // 100 older docs whose names sort BEFORE the newest, plus one recent doc whose
    // name sorts LAST — under an alphabetical cap it would fall into the omitted bucket.
    for (let i = 0; i < 100; i++) {
      const f = path.join(hermitDir, 'compiled', `aaa-old-${String(i).padStart(2, '0')}.md`);
      fs.writeFileSync(f, 'body\n');
      fs.utimesSync(f, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    }
    const recent = path.join(hermitDir, 'compiled', 'zzz-newest.md');
    fs.writeFileSync(recent, 'body\n');
    fs.utimesSync(recent, new Date('2026-07-05T00:00:00Z'), new Date('2026-07-05T00:00:00Z'));

    const state = loadDashboardState(hermitDir);
    expect(state.compiled_index.docs[0].name).toBe('zzz-newest.md');
    expect(state.compiled_index.omitted).toBe(1);
  }));
});

// ---------- renderDashboard ----------

describe('renderDashboard', () => {
  test('idle + fresh liveness renders "On watch", not "Idle"', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'state/execution.json', { state: 'idle', at: new Date().toISOString() });
    writeLivenessFile(hermitDir, 0);
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('On watch');
    expect(html).not.toContain('>Idle<');
  }));

  test('idle + stale liveness still renders "Idle" (stale proves nothing)', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'state/execution.json', { state: 'idle', at: new Date().toISOString() });
    writeLivenessFile(hermitDir, 900);
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('>Idle<');
    expect(html).not.toContain('On watch');
  }));

  test('in_progress + fresh liveness still renders "Working", not "On watch"', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'state/execution.json', { state: 'in_flight', at: new Date().toISOString() });
    writeLivenessFile(hermitDir, 0);
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('Working');
    expect(html).not.toContain('On watch');
  }));

  test('is a self-contained fragment with no doctype/html/head/body wrapper', withHermitDir((hermitDir) => {
    const state = loadDashboardState(hermitDir);
    const { html } = renderDashboard(state, { now: '2026-07-05T09:00:00Z' });
    expect(html).not.toMatch(/<!DOCTYPE/i);
    expect(html).not.toMatch(/<html/i);
    expect(html).not.toMatch(/<head>/i);
    expect(html).not.toMatch(/<body>/i);
    expect(html).toContain('<title>Hermit — Dashboard</title>');
  }));

  test('both page titles lead with the hermit name, never doubling it', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'config.json', upgraded({ agent_name: 'Atlas' }));
    const { html } = renderDashboard(loadDashboardState(hermitDir), { now: '2026-07-05T09:00:00Z' });
    expect(html).toContain('<title>Atlas — Dashboard</title>');
    expect(html).toContain('<h1>Atlas — Dashboard</h1>');
    expect(html).not.toContain('Hermit Dashboard');
  }));

  test('hash is stable across identical state regardless of the "now" timestamp', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'config.json', upgraded({ agent_name: 'shelly' }));
    const state = loadDashboardState(hermitDir);
    const a = renderDashboard(state, { now: '2026-07-05T09:00:00Z' });
    const b = renderDashboard(state, { now: '2026-07-05T10:30:00Z' });
    expect(a.hash).toBe(b.hash);
    expect(a.html).not.toBe(b.html); // displayed timestamp still differs
    expect(a.html).toContain('2026-07-05T09:00:00Z');
    expect(b.html).toContain('2026-07-05T10:30:00Z');
  }));

  test('hash changes when the underlying state changes', withHermitDir((hermitDir) => {
    const before = renderDashboard(loadDashboardState(hermitDir), { now: '2026-07-05T09:00:00Z' });
    writeTodayCost(hermitDir, 1.23, 5000);
    const after = renderDashboard(loadDashboardState(hermitDir), { now: '2026-07-05T09:00:00Z' });
    expect(before.hash).not.toBe(after.hash);
  }));

  test('never embeds config env values', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'config.json', upgraded({
      agent_name: 'shelly',
      env: { HERMIT_SECRET_TOKEN: 'super-secret-value-should-not-leak' },
    }));
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).not.toContain('super-secret-value-should-not-leak');
    expect(html).not.toContain('HERMIT_SECRET_TOKEN');
  }));

  test('still never embeds config env values when a brief is present', withHermitDir((hermitDir) => {
    writeJson(hermitDir, 'config.json', upgraded({
      agent_name: 'shelly',
      env: { HERMIT_SECRET_TOKEN: 'super-secret-value-should-not-leak' },
    }));
    writeLastBrief(hermitDir, 'morning', 'Brief text mentioning nothing sensitive.');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).not.toContain('super-secret-value-should-not-leak');
    expect(html).not.toContain('HERMIT_SECRET_TOKEN');
  }));

  test('renders the latest brief section, safely escaping markdown', withHermitDir((hermitDir) => {
    writeLastBrief(hermitDir, 'morning', 'Working on **the hub**. <script>alert(1)</script>');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('Latest brief');
    expect(html).toContain('(morning)');
    expect(html).toContain('<strong>the hub</strong>');
    expect(html).not.toContain('<script>alert(1)</script>');
  }));

  test('brief section shows when it was generated, so a stale brief is not undated', withHermitDir((hermitDir) => {
    writeLastBrief(hermitDir, 'morning', 'Brief body.', '2026-07-05T08:00:00Z');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('2026-07-05T08:00:00Z');
  }));

  test('renders the compiled-docs index, capped, excluding weekly-review files', withHermitDir((hermitDir) => {
    writeWeekly(hermitDir, '2026-W27', { week: '2026-W27' }, 'body');
    writeCompiledDoc(hermitDir, 'architecture-decisions.md', { title: '"Architecture Decisions"' }, 'body');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('Architecture Decisions');
    expect(html).toContain('architecture-decisions.md');
    expect(html).not.toContain('review-weekly-2026-W27.md');
  }));

  test('compiled-docs rows carry summary, type chip, date and tags, with search hidden until the script runs', withHermitDir((hermitDir) => {
    writeCompiledDoc(hermitDir, 'topic-direction.md', { title: 'Direction', type: 'topic', summary: 'Where it is going', updated: '2026-11-06', tags: '[market]' }, 'body');
    writeCompiledDoc(hermitDir, 'note-x.md', { title: 'Note X', type: 'note' }, 'body');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('<p class="doc-summary">Where it is going</p>');
    expect(html).toContain('<span class="chip chip-unknown">topic</span>');
    expect(html).toContain('2026-11-06');
    expect(html).toContain('#market');
    expect(html).toContain('data-type="topic" data-text="direction where it is going topic topic-direction.md market"');
    expect(html).toContain('<div class="doc-tools" hidden><input type="search" class="doc-search" placeholder="Search docs"');
    expect(html).toContain('<button type="button" class="doc-type" data-type="">All</button>');
    expect(html).toContain('data-type="note">note (1)</button>');
    expect(html).toContain('<p class="muted doc-empty" hidden>No matching docs.</p>');
    expect(html).toContain('localStorage');
  }));

  test('compiled-docs type buttons appear only when there is more than one type', withHermitDir((hermitDir) => {
    writeCompiledDoc(hermitDir, 'topic-a.md', { title: 'A', type: 'topic' }, 'body');
    writeCompiledDoc(hermitDir, 'topic-b.md', { title: 'B', type: 'topic' }, 'body');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).not.toContain('class="doc-types"');
    expect(html).toContain('class="doc-search"');
  }));

  test('compiled-docs filter script narrows rows by text and type and remembers the choice', withHermitDir((hermitDir) => {
    writeCompiledDoc(hermitDir, 'topic-direction.md', { title: 'Direction', type: 'topic', summary: 'Market plan' }, 'body');
    writeCompiledDoc(hermitDir, 'note-x.md', { title: 'Note X', type: 'note' }, 'body');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
    // Minimal DOM double: just the elements and properties the script touches.
    const el = (props: Record<string, any> = {}) => ({ hidden: true, value: '', dataset: {}, attrs: {} as Record<string, string>, listeners: {} as Record<string, () => void>,
      setAttribute(k: string, v: string) { this.attrs[k] = v; }, addEventListener(k: string, f: () => void) { this.listeners[k] = f; }, ...props });
    const rows = [el({ dataset: { type: 'topic', text: 'direction market plan topic topic-direction.md' } }), el({ dataset: { type: 'note', text: 'note x note note-x.md' } })];
    const buttons = [el({ dataset: { type: '' } }), el({ dataset: { type: 'note' } }), el({ dataset: { type: 'topic' } })];
    const tools = el(), search = el(), empty = el();
    const card = { querySelector: (q: string) => ({ '.doc-tools': tools, '.doc-search': search, '.doc-empty': empty } as any)[q],
      querySelectorAll: (q: string) => q === '.doc-type' ? buttons : rows };
    const store: Record<string, string> = {};
    const localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } };
    new Function('document', 'localStorage', script)({ currentScript: { parentElement: card } }, localStorage);
    expect(tools.hidden).toBe(false);
    expect(rows.map(r => r.hidden)).toEqual([false, false]);
    search.value = 'market'; search.listeners.input();
    expect(rows.map(r => r.hidden)).toEqual([false, true]);
    search.value = ''; search.listeners.input();
    buttons[1].listeners.click();
    expect(rows.map(r => r.hidden)).toEqual([true, false]);
    expect(buttons[1].attrs['aria-pressed']).toBe('true');
    expect(JSON.parse(store['hermit-dashboard-docs'])).toEqual({ q: '', type: 'note' });
    search.value = 'nothing-matches'; search.listeners.input();
    expect(empty.hidden).toBe(false);
  }));

  test('renders pending decisions as waiting on you', withHermitDir(hermitDir => {
    writeJson(hermitDir, 'config.json', upgraded({ channels: LAB_CHAT }));
    mutateTask(hermitDir, 'open', undefined, { requester: 'agent', kind: 'proposal', title: 'Review configuration', done: 'Verified' }, '');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('Waiting on you');
    expect(html).toContain('From the agent: Review configuration. Waiting on you.');
    expect(html).not.toContain('consent');
    expect(html).not.toContain('<details class="proposal">');
  }));

  const PROPOSAL_BODY = [
    '## Context', 'Seen in the logs.', '', '## Problem', 'The page hides **detail**.', '',
    '## Proposed Solution (v1 plan)', '- Render the sections', '', '## Impact', 'Smaller pages.', '',
  ].join('\n');

  test('a proposal expands to its Context, Problem and Proposed Solution sections only', withHermitDir(hermitDir => {
    writeJson(hermitDir, 'config.json', upgraded({ channels: LAB_CHAT }));
    mutateTask(hermitDir, 'open', undefined, { requester: 'agent', kind: 'proposal', title: 'Show detail', done: 'Verified', 'body-stdin': true }, PROPOSAL_BODY);
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('<details class="proposal"><summary><p class="rail-title">From the agent: Show detail. Waiting on you.</p></summary>');
    expect(html).toContain('<h3>Context</h3>');
    expect(html).toContain('Seen in the logs.');
    expect(html).toContain('<h3>Problem</h3>');
    expect(html).toContain('The page hides <strong>detail</strong>.');
    expect(html).toContain('<h3>Proposed Solution (v1 plan)</h3>');
    expect(html).toContain('<li>Render the sections</li>');
    expect(html).not.toContain('Smaller pages.');
  }));

  test('proposalDetails reads headings only inside the Proposal section', () => {
    expect(proposalDetails('## Progress\n## Problem\nnot this\n')).toBe('');
    expect(proposalDetails('## Problem\nnot this\n## Proposal\n## Problem\nthis\n## References\nno')).toBe('### Problem\nthis');
  });

  test('proposalDetails ignores headings inside code fences and demotes nested headings', () => {
    const body = '## Proposal\n## Proposed Solution\n### Step\n```md\n## Notes\n```\nafter\n## Impact\nno';
    expect(proposalDetails(body)).toBe('### Proposed Solution\n#### Step\n```md\n## Notes\n```\nafter');
  });

  test('a non-technical install hides spend, alert text and proposal detail', withHermitDir(hermitDir => {
    writeJson(hermitDir, 'config.json', upgraded({ operator_profile: 'non-technical', channels: LAB_CHAT }));
    writeTodayCost(hermitDir, 1.23, 4567);
    writeJson(hermitDir, 'state/alert-state.json', { alerts: { 'watchdog:x': { text: 'Watchdog restarted the process', timestamp: '2026-07-05T08:00:00Z' } } });
    mutateTask(hermitDir, 'open', undefined, { requester: 'agent', kind: 'proposal', title: 'Show detail', done: 'Verified', 'body-stdin': true }, PROPOSAL_BODY);
    // The page is for the home chat, which was not asked: the proposal is not named there.
    expect(loadDashboardState(hermitDir).waiting).toEqual([]);
    writeJson(hermitDir, 'config.json', upgraded({ operator_profile: 'non-technical', channels: { discord: { ...LAB_CHAT.discord, maintainer_channel_id: 'HOME' } } }));
    markAsked(hermitDir, 'discord:HOME');
    const state = loadDashboardState(hermitDir);
    expect(state.waiting[0].details_html).toBe('');
    const { html } = renderDashboard(state);
    expect(html).not.toContain('$1.23');
    expect(html).not.toContain('Spent today');
    expect(html).not.toContain('Tokens');
    expect(html).not.toContain('Watchdog restarted the process');
    expect(html).toContain('Needs you');
    expect(html).toContain('From the agent: Show detail. Waiting on you.');
    expect(html).not.toContain('<details class="proposal">');
    expect(html).not.toContain('The page hides');
  }));

  test('a client page shows shared pages and the weekly card only when the review is shared', withHermitDir(hermitDir => {
    fs.writeFileSync(path.join(hermitDir, 'config.json'), JSON.stringify(upgraded({ operator_profile: 'non-technical' })));
    writeCompiledDoc(hermitDir, 'topic-bare.md', { title: 'Bare' }, 'body');
    writeCompiledDoc(hermitDir, 'topic-operator.md', { title: 'Operator', audience: 'operator' }, 'body');
    writeCompiledDoc(hermitDir, 'topic-shared.md', { title: 'Shared', audience: 'shared' }, 'body');
    writeWeekly(hermitDir, '2026-W26', { week: '2026-W26', total_cost_usd: '9.87' }, 'Prior week');
    writeWeekly(hermitDir, '2026-W27', { week: '2026-W27', total_cost_usd: '6.54', audience: 'operator' }, 'Private week');
    let state = loadDashboardState(hermitDir);
    expect(state.compiled_index.docs.map(d => d.name)).toEqual(['topic-shared.md']);
    expect(state.weekly).toBeNull();
    writeWeekly(hermitDir, '2026-W27', { week: '2026-W27', total_cost_usd: '6.54', audience: 'shared' }, 'Public week');
    state = loadDashboardState(hermitDir);
    expect(state.weekly?.body_html).toContain('Public week');
    // The unlabelled prior week lends no figure to the comparison.
    expect(state.weekly).toMatchObject({ has_prior: false, prior_cost_usd: null });
  }));

  test('a client page lists the questions its home chat would see', withHermitDir(hermitDir => {
    const ask = (conversation: string | undefined, title: string) => {
      const { id } = mutateTask(hermitDir, 'open', undefined, { requester: 'discord:u1', title, done: 'Answered', ...(conversation ? { conversation } : {}) }, '') as any;
      mutateTask(hermitDir, 'block', id, { 'waiting-on': 'requester', 'status-line': 'Waiting', next: 'Answer', option: ['yes', 'no'] }, '');
    };
    ask('discord:HOME', 'Home question');
    ask('discord:HR', 'Salary question');
    ask('discord:PUB', 'Public thread question');
    ask('discord:PRIV', 'Private thread question');
    ask('discord:NEW', 'Uncached thread question');
    mutateTask(hermitDir, 'open', undefined, { requester: 'agent', kind: 'proposal', title: 'Admin offer', done: 'Verified' }, '');
    const fetched_at = '2026-07-05T08:00:00Z';
    writeJson(hermitDir, 'state/channel-chats.json', { discord: { chats: {
      PUB: { type: 11, parent_id: 'HOME', guild_id: 'G', fetched_at }, PRIV: { type: 12, parent_id: 'HOME', guild_id: 'G', fetched_at },
    } } });
    const titles = (operator_profile: string) => {
      fs.writeFileSync(path.join(hermitDir, 'config.json'), JSON.stringify(upgraded({ operator_profile, channels: { discord: { enabled: true, default_chat_id: 'HOME' } } })));
      const state = loadDashboardState(hermitDir);
      const waiting = state.waiting.map(row => row.title).sort();
      // Custom renderers read these too; the count tile still covers every task.
      expect(state.tasks.map(task => task.title).sort()).toEqual(waiting);
      expect(state.by_person.flatMap(person => person.promised.map(row => row.title)).sort()).toEqual(waiting);
      expect(state.by_person.flatMap(person => person.waiting.map(row => row.title)).sort()).toEqual(waiting);
      expect(state.open_tasks).toBe(6);
      return waiting;
    };
    expect(titles('non-technical')).toEqual(['Home question', 'Public thread question']);
    // The admin offer no chat gets waits on the host, off every page.
    expect(titles('technical')).toHaveLength(5);
  }));

  test('a technical install keeps spend and alert text', withHermitDir(hermitDir => {
    writeTodayCost(hermitDir, 1.23, 4567);
    writeJson(hermitDir, 'state/alert-state.json', { alerts: { 'watchdog:x': { text: 'Watchdog restarted the process', timestamp: '2026-07-05T08:00:00Z' } } });
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('$1.23');
    expect(html).toContain('Watchdog restarted the process');
  }));

  test('the default page leaves out the by-person card', withHermitDir(hermitDir => {
    writeJson(hermitDir, 'config.json', upgraded({ channels: LAB_CHAT }));
    mutateTask(hermitDir, 'open', undefined, { requester: 'agent', kind: 'proposal', title: 'Review configuration', done: 'Verified' }, '');
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).not.toContain('By person');
  }));

  test('shows placeholder copy for empty proposals and alerts', withHermitDir((hermitDir) => {
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).toContain('Nothing waiting on you.');
    expect(html).toContain('No active alerts.');
  }));

  test('omits the weekly card entirely when there is no review yet', withHermitDir((hermitDir) => {
    const { html } = renderDashboard(loadDashboardState(hermitDir));
    expect(html).not.toContain('<h2>Week ');
    expect(html).not.toContain('<details class="weekly-body">');
  }));
});
