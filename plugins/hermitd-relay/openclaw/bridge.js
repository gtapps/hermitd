// OpenClaw side of hermitd-relay. Runs inside the OpenClaw Gateway as a plugin.
//
// Inbound: message_received caches per-message facts (room, thread, sender name, media);
// before_dispatch claims every message from an allowlisted conversation, so OpenClaw never
// starts its own agent turn for it, and queues a front-end-neutral event. A failure inside
// the claim is still a claim: an allowlisted chat is never answered by OpenClaw.
//
// Outbound: one loopback Gateway client (the Gateway's own token, operator origin) calls
// `send` and `message.action` edit/react. Platform-neutral: chat_id is
// "<channelId>:<conversationId>" exactly as OpenClaw names them, and the target is passed back
// verbatim.
//
// API: the HTTP contract in ../docs/feeder-contract.md, behind a Bearer secret.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const MIN_OPENCLAW_VERSION = "2026.12.1";
const FACT_TTL_MS = 120000;
const UNLISTED_KEEP = 10;

/** Compares OpenClaw calendar versions like 2026.12.1; non-numeric parts count as 0. */
export function versionAtLeast(version, min) {
  const a = String(version ?? "").split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  const b = min.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
  }
  return true;
}

/**
 * @param {object} api            the OpenClaw plugin api (on, pluginConfig, runtime, config, logger)
 * @param {() => Promise<Function>} loadGatewayClient resolves the SDK's GatewayClient class
 * @returns {{ server: http.Server, status: () => object, ready: Promise<void> }}
 */
export function createBridge(api, loadGatewayClient) {
  const cfg = api.pluginConfig ?? {};
  const allowed = new Set(Array.isArray(cfg.conversations) ? cfg.conversations : []);
  const stateRoot = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  const warn = (m) => (api.logger?.warn ?? console.warn)(`hermitd-relay: ${m}`);

  let secret = "";
  try { secret = fs.readFileSync(cfg.secretFile ?? path.join(stateRoot, "hermitd-relay.secret"), "utf8").trim(); } catch {}

  const version = api.runtime?.version ?? null;
  const checks = {
    version: versionAtLeast(version, MIN_OPENCLAW_VERSION),
    secret: secret.length > 0,
    message_received: false,
    before_dispatch: false,
    gateway_client: false,
  };
  let gatewayError = "pending";

  const facts = new Map();
  const queue = [];
  const waiters = [];
  const attachments = new Map();
  const unlisted = [];
  const push = (ev) => { queue.push(ev); while (waiters.length) waiters.shift()(); };
  // A long poll waits for the next event or its deadline, and leaves no waiter behind either way.
  const waitForEvent = (ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); const i = waiters.indexOf(done); if (i >= 0) waiters.splice(i, 1); resolve(); };
    const timer = setTimeout(done, ms);
    waiters.push(done);
  });
  // Message ids are only unique per platform account, so facts are keyed by both.
  const factKey = (ctx, messageId) => `${ctx?.channelId ?? ""}|${ctx?.accountId ?? ""}|${messageId}`;

  const register = (hook, fn) => {
    try { if (typeof api.on !== "function") return false; api.on(hook, fn); return true; } catch (e) { warn(`cannot register ${hook}: ${e}`); return false; }
  };

  checks.message_received = register("message_received", async (event, ctx) => {
    if (!event?.messageId) return;
    facts.set(factKey(ctx, event.messageId), {
      conversation: String(ctx?.conversationId ?? ""), channel: ctx?.channelId,
      threadId: event.threadId ?? null,
      senderName: event.metadata?.senderName ?? event.metadata?.senderUsername,
      media: Array.isArray(event.media) ? event.media : [], at: Date.now(),
    });
    for (const [k, v] of facts) if (Date.now() - v.at > FACT_TTL_MS) facts.delete(k);
  });

  checks.before_dispatch = register("before_dispatch", async (event, ctx) => {
    let chatId = "";
    try {
      const key = factKey(ctx, event.messageId);
      let f = facts.get(key);
      for (let i = 0; !f && checks.message_received && i < 20; i++) { await new Promise((r) => setTimeout(r, 25)); f = facts.get(key); }
      const channel = ctx?.channelId ?? event.channel ?? f?.channel;
      chatId = `${channel}:${f?.conversation || String(ctx?.conversationId ?? "")}`;
      if (!allowed.has(chatId)) {
        if (!unlisted.includes(chatId)) { unlisted.unshift(chatId); unlisted.length = Math.min(unlisted.length, UNLISTED_KEEP); }
        return undefined;
      }
      const att = (f?.media ?? []).filter((m) => m?.path).map((m) => {
        const id = crypto.randomBytes(6).toString("hex");
        attachments.set(id, m.path);
        let size; try { size = fs.statSync(m.path).size; } catch {}
        return { id, name: path.basename(m.path), mime: m.contentType, kind: m.kind, size };
      });
      push({
        chat_id: chatId, message_id: String(event.messageId ?? ""), thread_id: f?.threadId ?? null,
        user_id: String(event.senderId ?? ""), user: f?.senderName ?? String(event.senderId ?? ""),
        text: event.content ?? "", ts: new Date(event.timestamp ?? Date.now()).toISOString(), attachments: att,
      });
      return { handled: true };
    } catch (e) {
      warn(`claim failed: ${e}`);
      // Failed before the chat was known: fall back to the dispatch context alone.
      const fallback = chatId || `${ctx?.channelId}:${ctx?.conversationId}`;
      return allowed.has(fallback) ? { handled: true } : undefined;
    }
  });

  // Outbound: a persistent loopback Gateway client.
  let GatewayClient = null;
  let client = null;
  let connecting = null;
  const connect = () => {
    if (connecting) return connecting;
    connecting = new Promise((resolve, reject) => {
      const token = process.env.OPENCLAW_GATEWAY_TOKEN || api.config?.gateway?.auth?.token;
      const port = process.env.OPENCLAW_GATEWAY_PORT || api.config?.gateway?.port || 18789;
      const timer = setTimeout(() => reject(new Error("gateway_hello_timeout")), 15000);
      const c = new GatewayClient({
        url: `ws://127.0.0.1:${port}`, token, clientName: "gateway-client", mode: "backend", role: "operator",
        scopes: ["operator.write", "operator.read"],
        onHelloOk: () => { clearTimeout(timer); client = c; resolve(c); },
        onClose: () => { client = null; connecting = null; },
      });
      c.start();
    }).catch((e) => { connecting = null; throw e; });
    return connecting;
  };
  const gw = async (method, params) => (client ?? (await connect())).request(method, params, { timeoutMs: 30000 });
  const idem = () => crypto.randomBytes(8).toString("hex");
  const split = (chatId) => { const i = String(chatId).indexOf(":"); return i < 1 ? null : { channel: chatId.slice(0, i), to: chatId.slice(i + 1) }; };
  const pickId = (o) => o?.messageId ?? o?.result?.messageId ?? o?.result?.eventId ?? null;

  const ready = (async () => {
    try {
      GatewayClient = await loadGatewayClient();
      if (typeof GatewayClient !== "function") throw new Error("GatewayClient missing from the SDK");
      if (!(process.env.OPENCLAW_GATEWAY_TOKEN || api.config?.gateway?.auth?.token)) throw new Error("no Gateway token");
      checks.gateway_client = true;
      gatewayError = null;
    } catch (e) {
      gatewayError = String(e?.message ?? e);
      warn(`outbound unavailable: ${gatewayError}`);
    }
  })();

  const status = () => {
    const ok = Object.values(checks).every(Boolean);
    return {
      ok, kind: "openclaw", openclaw_version: version, min_openclaw_version: MIN_OPENCLAW_VERSION, checks,
      ...(gatewayError ? { gateway_client_error: gatewayError } : {}),
      claiming: checks.before_dispatch ? [...allowed] : [],
      recent_unlisted: [...unlisted],
    };
  };

  const outbound = async (fn) => {
    if (!checks.gateway_client) return { ok: false, error: `outbound_unavailable:${gatewayError}` };
    try { return { ok: true, ...(await fn()) }; } catch (e) { return { ok: false, error: String(e?.message ?? e).slice(0, 400) }; }
  };

  const tmpDir = path.join(os.tmpdir(), "hermitd-relay-out");
  const routes = {
    "GET /status": async () => status(),
    "POST /idle": async () => ({ ok: true }),
    "GET /events": async (url, body, res) => {
      const wait = Math.min(Number(url.searchParams.get("wait") ?? 25), 55) * 1000;
      let gone = false;
      res.on("close", () => { gone = true; });
      if (!queue.length) await waitForEvent(wait);
      // A poller that left keeps nothing: its events stay queued for the next one.
      if (gone) return null;
      return { events: queue.splice(0) };
    },
    "POST /send": async (url, body) => {
      const t = split(body.chat_id);
      if (!t) return { ok: false, error: "bad_chat_id" };
      return outbound(async () => {
        const base = { channel: t.channel, to: t.to, ...(body.thread_id ? { threadId: String(body.thread_id) } : {}) };
        const files = Array.isArray(body.files) ? body.files : [];
        const written = [];
        try {
          let first = null;
          if (!files.length) first = await gw("send", { ...base, message: body.text ?? "", idempotencyKey: idem() });
          for (const [i, f] of files.entries()) {
            fs.mkdirSync(tmpDir, { recursive: true });
            const p = path.join(tmpDir, `${idem()}-${path.basename(String(f.name ?? "file"))}`);
            fs.writeFileSync(p, Buffer.from(String(f.data_b64 ?? ""), "base64"));
            written.push(p);
            const r = await gw("send", { ...base, message: i === 0 ? body.text ?? "" : "", mediaUrl: p, idempotencyKey: idem() });
            first ??= r;
          }
          return { message_id: pickId(first) };
        } finally {
          for (const p of written) fs.rm(p, () => {});
        }
      });
    },
    "POST /edit": async (url, body) => {
      const t = split(body.chat_id);
      if (!t) return { ok: false, error: "bad_chat_id" };
      return outbound(async () => { await gw("message.action", { channel: t.channel, action: "edit", params: { to: t.to, messageId: String(body.message_id), message: String(body.text ?? "") }, conversationReadOrigin: "direct-operator", idempotencyKey: idem() }); return {}; });
    },
    "POST /react": async (url, body) => {
      const t = split(body.chat_id);
      if (!t) return { ok: false, error: "bad_chat_id" };
      return outbound(async () => { await gw("message.action", { channel: t.channel, action: "react", params: { to: t.to, messageId: String(body.message_id), emoji: String(body.emoji ?? "") }, conversationReadOrigin: "direct-operator", idempotencyKey: idem() }); return {}; });
    },
    "GET /attachment": async (url, body, res) => {
      const p = attachments.get(url.searchParams.get("id") ?? "");
      if (!p || !fs.existsSync(p)) return { status: 404 };
      res.writeHead(200, { "content-type": "application/octet-stream" });
      fs.createReadStream(p).on("error", () => res.destroy()).pipe(res);
      return null;
    },
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!secret || req.headers.authorization !== `Bearer ${secret}`) { res.writeHead(401).end(); return; }
      const url = new URL(req.url ?? "/", "http://relay");
      const h = routes[`${req.method} ${url.pathname}`];
      if (!h) { res.writeHead(404).end(); return; }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      const out = await h(url, raw ? JSON.parse(raw) : {}, res);
      if (out === null) return;
      if (out.status) { res.writeHead(out.status).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    } catch (e) {
      warn(`api error: ${e}`);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  // An unhandled listen error (EADDRINUSE on a second load) would throw inside the Gateway.
  server.on("error", (e) => warn(`feeder API cannot listen: ${e}`));
  server.listen(cfg.listenPort ?? 8081, cfg.listenHost ?? "127.0.0.1");

  return { server, status, ready };
}
