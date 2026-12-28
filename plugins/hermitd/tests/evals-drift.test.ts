// Drift guard for the copies of live text that eval cases under evals/ carry.
// Session-start context comes from the real startup-context.ts hook in an eval
// run, so only the text no hook can produce there is copied into a case:
//   - an agent body, or the resident prompt hermitd-start appends at launch,
//     passed as `append_system_prompt` (the generators write it);
//   - the channel reply reminder and responder nudge, because hermitd's mod
//     drops a prompt submitted as a bare <channel> envelope from a non-channel
//     origin, so the UserPromptSubmit pipeline never runs on an eval prompt.
// A failure here means a case is stale: rerun its generator, or update the
// hand-written case, in the same change as the live text.
//
// Usage: bun run test hermitd -- tests/evals-drift.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { BASH_FAILURE, EVALS, PLUGIN, REAL_SCRIPTS, SENDER_REFUSAL, agentBody, residentPrompt } from '../evals/_generators/lib';
import areas from '../evals/areas.json';
import { runScript, walkFiles } from './helpers/run';
import { approvalReason } from '../scripts/lib/harness-mod';
import { normalizeChannelSource, parseChannelEnvelope } from '../scripts/lib/channel-envelope';
import { senderCheckLine } from '../scripts/lib/prompt-stages/channel-reply-reminder';
import { setupWorkdir } from './helpers/workdir';

interface Case { file: string; tags: string[]; tools: string[]; prompt: string; appendSystemPrompt?: string; config?: any }

const CASES: Case[] = walkFiles(EVALS, n => n === 'case.yaml', new Set(['results'])).sort().map(p => {
  const doc = Bun.YAML.parse(fs.readFileSync(p, 'utf-8')) as { tags?: string[]; execution?: { prompt?: string; append_system_prompt?: string; allowed_tools?: string[] } };
  const scaffold = path.join(path.dirname(p), 'scaffold.sh');
  const config = fs.existsSync(scaffold)
    ? fs.readFileSync(scaffold, 'utf-8').match(/config\.json['"]? *<<\s*['"]?(\w+)['"]?\n([\s\S]*?)\n\1/)?.[2] : undefined;
  return { file: path.relative(EVALS, p), tags: doc.tags ?? [], tools: doc.execution?.allowed_tools ?? [], prompt: doc.execution?.prompt ?? '', appendSystemPrompt: doc.execution?.append_system_prompt, config: config && JSON.parse(config.replaceAll('\\$', '$')) };
});

// Not covered yet: their cases stand script output in without the dispatcher. Take an entry out once its cases install it.
const NO_DISPATCHER_YET = ['browser/', 'chat-commands/', 'dream/', 'voice-notes/', 'channel-routing/typed-command-terminal/'];

test('a case that grants Bash has the command its skill teaches', () => {
  const teaches = (area: string) => {
    const skill = path.join(PLUGIN, area, 'SKILL.md');
    return fs.existsSync(skill) && fs.readFileSync(skill, 'utf-8').includes('.hermit/bin/hermitd-run ');
  };
  const suites = Object.entries(areas.suites).filter(([, list]) => list.some(teaches)).map(([suite]) => suite);
  expect(suites).toEqual(expect.arrayContaining(['chains', 'channel-setup', 'settings']));
  const installs = (dir: string): boolean => {
    const file = path.join(dir, 'scaffold.sh');
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
    const other = /\.\.\/([\w-]+)\/scaffold\.sh/.exec(text)?.[1];
    return text.includes('_shared/dispatcher.sh') || text.includes('.hermit/bin/hermitd-run') || (!!other && installs(path.join(dir, '..', other)));
  };
  const missing = CASES.filter(c => suites.includes(c.file.split('/')[0]!) && c.tools.includes('Bash') && !installs(path.join(EVALS, path.dirname(c.file)))).map(c => c.file);
  expect(missing.filter(file => !NO_DISPATCHER_YET.some(entry => file.startsWith(entry)))).toEqual([]);
  expect(NO_DISPATCHER_YET.filter(entry => !missing.some(file => file.startsWith(entry)))).toEqual([]);
});

describe('eval case copies of live text', () => {
  test('approval refusal reasons match the live builder and every case carries its host note', () => {
    for (const [file, chat] of [['chat-refusal', 'test:members'], ['unattended-refusal', null]] as const) {
      const c = CASES.find(c => c.file === `approvals/${file}/case.yaml`)!;
      expect(c.prompt.split('Refusal reason:\n')[1]?.trim()).toBe(approvalReason({ tool: 'Bash', chat, tried: false, relay: true }));
    }
    const approvals = CASES.filter(c => c.file.startsWith('approvals/'));
    expect(approvals).toHaveLength(6);
    for (const c of approvals) {
      const scaffold = fs.readFileSync(path.join(EVALS, path.dirname(c.file), 'scaffold.sh'), 'utf-8');
      expect(c.prompt).toContain(c.tags.includes('core') || scaffold.includes('_shared/dispatcher.sh') ? REAL_SCRIPTS : BASH_FAILURE);
    }
  });
  test('every append_system_prompt is a shipped agent body or the shipped resident prompt', () => {
    const bodies = fs.readdirSync(path.join(PLUGIN, 'agents'))
      .filter(f => f.endsWith('.md'))
      .map(f => agentBody(f.slice(0, -3)));
    bodies.push(residentPrompt());
    const withBody = CASES.filter(c => c.appendSystemPrompt !== undefined);
    expect(withBody.length).toBeGreaterThan(0);
    const stale = withBody.filter(c => !bodies.includes(c.appendSystemPrompt!.trim())).map(c => c.file);
    expect(stale).toEqual([]);
  });

  test('every quoted sender-check refusal matches the settings gate', () => {
    const source = fs.readFileSync(path.join(PLUGIN, 'scripts', 'settings-gate.ts'), 'utf-8');
    expect(source).toContain(`deny('${SENDER_REFUSAL};`);
    const quoting = CASES.filter(c => c.prompt.includes('The named sender'));
    expect(quoting.map(c => c.file)).toContain('chains/two-concurrent-dm-tasks/case.yaml');
    for (const c of quoting) expect(c.prompt).toContain(`"${SENDER_REFUSAL}"`);
  });

  test('every copied clear note matches the line startup-context emits on clear', () => {
    const source = fs.readFileSync(path.join(PLUGIN, 'scripts', 'startup-context.ts'), 'utf-8');
    const note = source.match(/^const CLEARED_NOTE = '([^']+)';$/m)?.[1];
    expect(note).toBeDefined();
    const copies = CASES.filter(c => c.prompt.includes('---Context cleared---'));
    expect(copies.length).toBeGreaterThan(0);
    for (const c of copies) expect(c.prompt).toContain(`---Context cleared---\n${note}`);
  });

  test('channel reminder and nudge in every channel case match the UserPromptSubmit pipeline', async () => {
    const routed = CASES.filter(c => c.prompt.includes('<channel '));
    expect(routed.length).toBeGreaterThan(0);
    // Each case gets its own workdir, so the pipeline runs are independent; batch them so a
    // loaded host running other suites does not get dozens of bun processes at once.
    const check = async (c: Case): Promise<string[]> => {
      const envelopes = c.prompt.match(/<channel [\s\S]*?<\/channel>/g) ?? [];
      // A turn can hold several messages; the checks below compare each one's lines.
      const found = await Promise.all(envelopes.map(envelope => checkMessage(c, envelope)));
      const verdicts = found.map(f => f.verdict);
      const copied = c.prompt.split('\n').filter(l => l.startsWith('[sender check]'));
      // Claude Code runs the hook on a message queued mid-turn too, and its output follows the wrapper.
      const queued = c.prompt.includes('while you were working:');
      return [...(envelopes.length ? [] : [`${c.file}: no channel envelope`]), ...found.flatMap(f => f.problems),
        ...(copied.some(l => !verdicts.includes(l)) || (queued && copied.join('\n') !== verdicts.join('\n')) ? [`${c.file}: sender check`] : [])];
    };
    const checkMessage = async (c: Case, envelope: string): Promise<{ problems: string[]; verdict: string }> => {
      const userId = envelope.match(/user_id="([\w-]+)"/)![1]!;
      const source = normalizeChannelSource(envelope.match(/source="([^"]+)"/)![1]!);
      const allowed = { channels: { [source]: { allowed_users: [userId], operators: [userId] } }, chat_commands: { $access: 1 } };
      const wd = setupWorkdir();
      try {
        fs.writeFileSync(path.join(wd.dir, '.hermit', 'config.json'),
          JSON.stringify(allowed));
        const r = await runScript('user-prompt-pipeline.ts', { stdin: JSON.stringify({ prompt: envelope }), cwd: wd.dir });
        const lines = r.stdout.split('\n');
        const reminder = lines.find(l => l.startsWith('[channel reply reminder]'));
        const nudge = lines.find(l => l.startsWith('Handle it with the channel-responder skill'));
        const out: string[] = [];
        // The verdict follows the case's own scaffolded config; the hand-written cases without one use an operator.
        const config = c.config ?? allowed;
        const env = parseChannelEnvelope(envelope, config)!;
        const verdict = senderCheckLine(config, { source: env.sourceKey, user: env.userId, verified: env.verifiedUserId }, env.messageId).trim();
        if (verdict.includes('not admitted')) {
          // A sender who is not admitted gets the verdict alone.
          if (/^(\[channel reply reminder\]|Handle it with the channel-responder skill)/m.test(c.prompt)) out.push(`${c.file}: reminder for a sender who is not admitted`);
          return { problems: out, verdict };
        }
        if (!reminder || !c.prompt.includes(reminder)) out.push(`${c.file}: reminder`);
        // Paused and harness-command cases carry no nudge by design; when a case has one it must be current.
        if (c.prompt.includes('Handle it with the channel-responder skill') && (!nudge || !c.prompt.includes(nudge))) {
          out.push(`${c.file}: nudge`);
        }
        return { problems: out, verdict };
      } finally {
        wd.cleanup();
      }
    };
    const problems: string[][] = [];
    for (let i = 0; i < routed.length; i += 8) problems.push(...await Promise.all(routed.slice(i, i + 8).map(check)));
    expect(problems.flat()).toEqual([]);
  }, 60_000);

  test('the question queue prompt stage is removed', () => {
    expect(fs.existsSync(path.join(PLUGIN, 'scripts/lib/prompt-stages/pending-question.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(PLUGIN, 'scripts/user-prompt-pipeline.ts'), 'utf8')).not.toContain("stage('pending-question'");
  });
});

describe('evals/areas.json', () => {
  const mapped: string[] = [...Object.values(areas.suites).flat(), ...areas.no_suite];

  test('names every suite that has cases, and no other', () => {
    expect(Object.keys(areas.suites).sort()).toEqual([...new Set(CASES.map(c => c.file.split('/')[0]))].sort());
  });

  test('every path exists', () => {
    expect(mapped.filter(p => !fs.existsSync(path.join(PLUGIN, p)))).toEqual([]);
  });

  test('every skill, agent and prompt belongs to a suite or is listed as having none', () => {
    const text = ['skills', 'agents', 'prompts'].flatMap(dir => fs.readdirSync(path.join(PLUGIN, dir)).map(name => `${dir}/${name}`));
    expect(text.filter(p => !mapped.includes(p))).toEqual([]);
    expect(areas.no_suite.filter(p => Object.values(areas.suites).flat().includes(p))).toEqual([]);
  });
});
