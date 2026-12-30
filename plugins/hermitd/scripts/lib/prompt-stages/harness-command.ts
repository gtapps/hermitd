// Prompt admission for native mod commands and the remaining Stop-hook command.

import { clip, safeForLLM } from '../sanitize';
import { senderLabel } from '../channel-envelope';
import { channelBotIdentity } from '../channel-auth';
import { chatCommandAccess, chatCommandRefusal, type ChatCommandVerdict } from '../chat-commands';
import { mcpArg, parseHarnessCommand, resolveChatCommand, writePendingCommand, renderCommand, permissionModeRefusal } from '../harness-command';
import { resolveSlashCommand } from '../channel-slash-address';
import { getEnabledChannels } from '../channel-config';
import { loadMessages } from '../messages';
import type { ReplyTarget } from '../harness-mod';

import type { StageContext, StageResult } from './types';

export function resolveCommand(ctx: StageContext) {
  const env = ctx.envelope;
  if (!env?.body) return null;
  const addressed = resolveSlashCommand(env.body, channelBotIdentity(ctx.config(), env.source));
  if (!addressed) return null;
  const parsed = parseHarnessCommand(`${addressed.command}${addressed.rest}`)
    ?? resolveChatCommand(env.body, ctx.config(), channelBotIdentity(ctx.config(), env.source));
  return parsed && { ...parsed, name: addressed.command.slice(1) };
}

export async function mayRun(ctx: StageContext, parsed: NonNullable<ReturnType<typeof resolveCommand>>): Promise<ChatCommandVerdict> {
  const sender = ctx.config() ? await ctx.sender() : null;
  const action = parsed.command === '/mcp' && mcpArg(parsed.arg)?.action === 'login' ? 'login:tools' : undefined;
  return sender ? chatCommandAccess(ctx.config(), parsed.command.slice(1), sender, false, action) : { access: 'not_admitted', who: [] };
}

/**
 * Why an `!mcp` request is not run, or null. A bare /mcp opens a panel that blocks the
 * queue, and turning off a channel's own server cuts the chat that would turn it back on.
 * Claude Code names a plugin's servers `plugin:<plugin>:<server>`.
 */
function mcpRefusal(ctx: StageContext, arg: string | null): string | null {
  const config = ctx.config();
  const mcp = mcpArg(arg);
  if (!mcp) return loadMessages(ctx.dir, config?.language).t('mcp_usage');
  if (mcp.action !== 'disable' || config?.channel_mcp_gate === false) return null;
  const server = mcp.server.toLowerCase();
  const channel = getEnabledChannels(config).some(key => server.startsWith(`plugin:${String(config.channels[key].plugin ?? key).toLowerCase()}:`));
  return channel ? loadMessages(ctx.dir, config?.language).t('mcp_channel_gate', { server: mcp.server }) : null;
}

export async function run(ctx: StageContext): Promise<StageResult | void> {
  const env = ctx.envelope;
  const parsed = resolveCommand(ctx);
  if (!env || !parsed) return;
  const dir = ctx.dir;
  const verdict = await mayRun(ctx, parsed);
  if (verdict.access === 'not_admitted') return;
  if (verdict.access !== 'run') return { context: chatCommandRefusal(parsed.name, verdict) };
  const sender = (await ctx.sender())!;

  if (ctx.harnessMode) {
    const reply_to: ReplyTarget = { source: env.sourceKey, chat_id: env.chatId };
    if (env.messageId !== null) reply_to.message_id = env.messageId;
    if (env.thread !== null) reply_to.thread = env.thread;
    // A recovery restart or reset is mid-flight; a command now would race it.
    if (ctx.runtime()?.transition) {
      return { harness: { decision: 'refuse', reason: 'A restart or context reset is in progress. Resend the command once it finishes.', reply_to } };
    }
    const refusal = parsed.command === '/mcp' ? mcpRefusal(ctx, parsed.arg) : null;
    if (refusal) return { harness: { decision: 'refuse', reason: refusal, reply_to } };
    // !context answers on the text path: its table comes back from the run, not a stdout row.
    const chat = 'session' in parsed ? {
      session: parsed.session === 'helper' ? 'helper' as const : 'resident' as const, owner: ctx.conversation?.owner ?? 'resident', task: ctx.conversation?.task_id,
      ...('script' in parsed && parsed.script ? { script: true } : {}),
    } : parsed.command === '/context' ? { session: 'resident' as const, owner: 'resident', builtin: true } : null;
    return { harness: {
      decision: 'run', commands: [{ command: parsed.command, arg: parsed.arg }], dir, reply_to,
      ...(chat ? { chat } : {}),
      by: safeForLLM(clip(senderLabel(env), 64)), sender,
    } };
  }

  if (parsed.command !== '/permission-mode') return;

  // Interactive sessions store tmux_session: null (hermitd-start.ts), so there is no pane
  // to deliver into. Refuse HERE rather than recording a marker the drain could never
  // consume — otherwise the operator gets an acknowledgement for a command that silently
  // never happens.
  const runtime = ctx.runtime();
  if (!runtime || runtime.runtime_mode === 'interactive' || !runtime.tmux_session) return;

  // Refuse an unsettable permission mode HERE, for the same reason the interactive check
  // above refuses: recording a marker the drain will not act on would acknowledge a switch
  // that never happens. Unlike an unauthorized sender this is not silent — the request was
  // legitimate, so the operator gets told why it is being declined.
  if (parsed.command === '/permission-mode' && parsed.arg) {
    const refusal = permissionModeRefusal(parsed.arg);
    if (refusal) {
      return {
        context: `[harness-command] refused "${renderCommand(parsed)}": ${refusal}\n`,
      };
    }
  }

  const by = safeForLLM(clip(senderLabel(env), 64));
  const ok = writePendingCommand(dir, {
    command: parsed.command,
    arg: parsed.arg,
    by, sender,
    requested_at: new Date().toISOString(),
  });
  if (!ok) return;

  ctx.suppressResponderInvoke = true;
  const rendered = renderCommand(parsed);
  return {
    context: `[harness-command] "${rendered}" requested by ${by} — will be applied to this session when the current turn ends. End the turn with no tool call and no reply.\n`,
  };
}
