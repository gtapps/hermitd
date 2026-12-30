import fs from 'node:fs';
import { ensureDisplay } from '../browser-display';
import type { LinkResult } from '../browser-viewer';
import { browserRight, handbackWatched, linkRoute } from './browser-link';
import { browserDeployment } from './browser-runtime';
import { linkControlSocket } from './browser-tunnel';
import { openDiscordDm } from './channel-chats';
import { DIRECT_SEND_CHANNELS, getEnabledChannels } from './channel-config';
import { sendToChannel } from './channel-send';
import { readSettledConfig } from './config-read';
import { parseKey } from './conversation-key';
import { readTasks } from './tasks';
import { readExecution } from './turn-state';

type Control = (body: { action: 'open' | 'close'; task?: string; login?: string; url?: string }) => Promise<LinkResult>;
interface SendLinkOptions { terminal?: boolean; here?: boolean; recipient?: string; control?: Control }

const PLACEHOLDER = '{link}';

/** Talks to this agent's viewer, starting the display when it is down. */
async function viewerControl(dir: string): Promise<Control | null> {
  if ('blocker' in await ensureDisplay(dir)) return null;
  const socket = linkControlSocket(dir);
  const control: Control = async body => await (await fetch('http://viewer/', { unix: socket, method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(240_000) })).json() as LinkResult;
  // Links may have been turned on a moment ago; the display starts the viewer within seconds.
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await Bun.sleep(250)) {
    if (!fs.existsSync(socket)) continue;
    try { const connection = await Bun.connect({ unix: socket, socket: { data() {} } }); connection.end(); return control; } catch {}
  }
  return null;
}

/**
 * Sends the person a task waits on their takeover link. On channels with a built-in sender the link goes
 * straight to that person's private chat and never comes back to the caller. `here` returns it instead,
 * for a one-to-one conversation on a terminal, an app or another channel.
 */
export async function sendTakeoverLink(dir: string, taskId: string, message: string, options: SendLinkOptions = {}): Promise<Record<string, unknown>> {
  const config = readSettledConfig(dir);
  const { browser } = config;
  const tailscale = browser.host && browser.port ? { tailscale_link: `https://${browser.host}:${browser.port}/?task=${taskId}` } : {};
  const refuse = (reason: string) => ({ status: 'refused', reason, ...tailscale });
  if (!linkRoute(browser)) return refuse('links_off');
  if (browserDeployment(dir) === 'docker_host') return refuse('docker_host_session');
  if (!handbackWatched(config)) return refuse('handback_monitor_missing');
  const openTask = () => readTasks(dir).find(record => record.id === taskId && record.status === 'open');
  const task = openTask();
  const login = task?.waiting_label;
  if (!login || task.waiting_on !== 'admin' || !task.waiting_since || !browserRight(dir, login)) return refuse('task_not_waiting_on_admin');

  const source = task.conversation ? parseKey(task.conversation).source : null;
  const turn = readExecution(dir).source;
  const direct = DIRECT_SEND_CHANNELS.find(channel => channel === source || turn === `channel:${channel}`);
  if (options.here && direct) return refuse('private_chat_only');
  const channel = login.split(':')[0];
  if (options.here && !options.terminal && (options.recipient !== login || DIRECT_SEND_CHANNELS.some(id => id === channel) || channel === 'tailscale')) return refuse('private_chat_only');
  let target: { id: string; chat_id: string } | undefined;
  if (!options.here) {
    if (message.split(PLACEHOLDER).length !== 2) return refuse('link_placeholder_missing');
    if (message.length > 1500) return refuse('message_too_long');
    const enabled = getEnabledChannels(config);
    const id = DIRECT_SEND_CHANNELS.find(name => name === channel);
    const user = login.slice(channel.length + 1);
    if (id && enabled.includes(id) && /^[1-9]\d*$/.test(user)) {
      const chat_id = id === 'discord' ? await openDiscordDm(dir, config, user) : user;
      if (chat_id) target = { id, chat_id };
    }
    if (!target) return { status: 'no_private_chat', login };
  }

  const control = options.control ?? await viewerControl(dir);
  if (!control) return refuse('viewer_not_running');
  const opened = await control({ action: 'open', task: taskId, login });
  if (opened.status !== 'open') return refuse(opened.reason);
  // The task may have been cancelled or reassigned while the address was opening.
  const current = openTask();
  if (current?.waiting_on !== 'admin' || current.waiting_label !== login || !browserRight(dir, login)) {
    await control({ action: 'close', url: opened.url });
    return { status: 'refused', reason: 'task_not_waiting_on_admin' };
  }
  if (!target) return { status: 'open', login, link: opened.url };
  const sent = await sendToChannel(dir, message.replace(PLACEHOLDER, () => opened.url), { target, sensitive: true, recordHealth: false });
  if (!sent.ok) {
    await control({ action: 'close', url: opened.url });
    return { status: 'no_private_chat', login };
  }
  return { status: 'sent', login, channel: target.id };
}
