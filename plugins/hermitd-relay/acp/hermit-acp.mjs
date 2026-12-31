#!/usr/bin/env node
// hermitd-relay ACP adapter: a stdio ACP (v1 or v2) agent that an ACP client such as OpenClaw's
// acpx starts. It is a feeder for the relay channel: prompts become front-end-neutral
// events (chat_id "acp:<sessionId>"), and the agent's replies stream back as
// agent_message_chunk updates. Connected v2 sessions can also receive delayed results.
//
// A matching final command result closes its turn immediately. Other replies close
// on POST /idle, with --turn-timeout-s as a safety net. Sessions can request a
// command menu. A one-use wake turn accepts only its matching notice.
//
// OpenClaw does not post image blocks. With --out-route=<chat_id> those go
// through the OpenClaw relay plugin's
// Gateway send instead (POST <bridge-url>/send).
//
// Options: --secret-file=<path> (required, shared with the OpenClaw relay plugin)
//          --port=8082 --host=127.0.0.1 --out-route=<chat_id> --bridge-url=http://127.0.0.1:8081
//          --name=<one line> --wake-timeout-s=10
//          --media-dir=<dir> --turn-timeout-s=1800 --late-results=auto|hold|out-route

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const SECRET = fs.readFileSync(arg("secret-file", process.env.HERMITD_RELAY_SECRET_FILE ?? ""), "utf8").trim();
const PORT = Number(arg("port", "8082"));
const HOST = arg("host", "127.0.0.1");
const OUT_ROUTE = arg("out-route", "");
const LATE_RESULTS = arg("late-results", "auto");
if (!["auto", "hold", "out-route"].includes(LATE_RESULTS) || (LATE_RESULTS === "out-route" && !OUT_ROUTE.trim()) || process.argv.includes("--late-results")) {
  throw new Error("Invalid --late-results: use auto, hold or supply out-route with --out-route");
}
const BRIDGE_URL = arg("bridge-url", "http://127.0.0.1:8081").replace(/\/+$/, "");
const envelope = commandEnvelope(arg("command-envelope", ""));
const name = arg("name");
if (process.argv.includes("--name") || (name !== undefined && (!name.trim() || /[\r\n\u2028\u2029]/.test(name)))) {
  throw new Error("Invalid --name: supply one line");
}
const identity = () => name ? { configOptions: [{
  [v2 ? "configId" : "id"]: "model", name: "Agent", category: "model", type: "select",
  currentValue: "agent", options: [{ value: "agent", name }],
}] } : {};
const preamble = arg("command-preamble", "");
if (preamble && (!envelope || !preamble.trim() || /[\r\n\u2028\u2029]/.test(preamble))) {
  throw new Error("Invalid --command-preamble: supply one line with --command-envelope");
}
// Inbound images stay private to this process: a fresh 0700 folder, removed on exit.
const MEDIA_DIR = arg("media-dir", "") || fs.mkdtempSync(path.join(os.tmpdir(), "hermitd-relay-acp-"));
fs.mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 });
const OWN_MEDIA_DIR = !arg("media-dir", "");
const MAX_FILES = 100;
const WAKE_TIMEOUT_MS = Number(arg("wake-timeout-s", "10")) * 1000;
if (!Number.isFinite(WAKE_TIMEOUT_MS) || WAKE_TIMEOUT_MS <= 0 || WAKE_TIMEOUT_MS > 2147483647)
  throw new Error("Invalid --wake-timeout-s");
// Just past the relay's own 10 s limit on each menu lookup.
const MENU_WAIT_MS = Number(process.env.HERMITD_RELAY_TEST_MENU_WAIT_MS ?? 12000);
const TURN_TIMEOUT_MS = Number(arg("turn-timeout-s", "1800")) * 1000;
const [KEEP_ALIVE_MS, KEEP_ALIVE_LIMIT_MS] =
  (process.env.HERMITD_RELAY_TEST_KEEP_ALIVE_MS ?? "60000,14400000").split(",").map(Number);

const out = (m, callback) => process.stdout.write(JSON.stringify(m) + "\n", callback);
const rid = () => crypto.randomBytes(6).toString("hex");

let v2 = false;
let t3 = false;
const sessions = new Map();
function update(sessionId, update, callback) {
  const session = sessions.get(sessionId);
  if (session) session.activeAt = Date.now();
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }, callback);
}
function running(sid) {
  update(sid, { sessionUpdate: "state_update", state: "running" });
}
function finishPrompt(sid, id, stopReason) {
  if (v2) update(sid, { sessionUpdate: "state_update", state: "idle", stopReason });
  else out({ jsonrpc: "2.0", id, result: { stopReason } });
}

const queue = [];
const waiters = [];

// Retain terminal events until the relay confirms recording them. Never hold a
// client turn indefinitely when the poller disappears.
const CLOSURE_EXPIRY_MS = Number(process.env.HERMITD_RELAY_TEST_CLOSURE_EXPIRY_MS ?? 60000);
const closures = new Map();
function closeEvent(sid, turn, stopReason, finish, quote) {
  const id = turn.messageId;
  const event = { type: "closed", chat_id: `acp:${sid}`, message_id: id,
    ...(quote != null ? { outcome: "replaced", quote }
      : { outcome: stopReason === "end_turn" && turn.textReply ? "ended" : "cancelled" }) };
  const complete = () => { finish?.(); finish = undefined; };
  const timer = finish && setTimeout(complete, 1000);
  // A replaced prompt still accepts answers, so its outcome and a later stop wait for the relay however long it is away.
  const expiry = turn.replaced ? undefined : setTimeout(() => closures.delete(id), CLOSURE_EXPIRY_MS);
  closures.set(id, { event, sent: false, stopped: turn.replaced && quote == null, confirm() { clearTimeout(timer); clearTimeout(expiry); complete(); closures.delete(id); } });
  wakePollers();
}

// T3 Code sends session/cancel and then a new prompt when someone writes during a turn, and
// session/close when they press Stop. Wait briefly to learn which one a cancel was. The prompt
// took up to 95 ms on an idle machine and 1.7 s on one with four busy processes per core.
const REPLACE_MS = 2500;
const interrupted = new Map();
const replaced = new Map();
function settleInterrupted(sid, next) {
  const held = interrupted.get(sid);
  if (!held) return;
  interrupted.delete(sid);
  clearTimeout(held.timer);
  const { turn, unread } = held;
  if (!next) {
    stopReplaced(sid);
    return turn.messages && closeEvent(sid, turn, "cancelled");
  }
  if (turn.messages) {
    turn.replaced = true;
    replaced.set(sid, [...(replaced.get(sid) ?? []), turn]);
    return closeEvent(sid, turn, "cancelled", undefined, turn.quote);
  }
  // The agent never saw it, so both messages reach it as one. Commands stay separate.
  if ([unread.text, next.text].some(text => SLASH.test(text) || /^![a-z0-9_-]+(?:\s|$)/i.test(text))) return;
  next.text = `${unread.text}\n\n${next.text}`;
  next.attachments = [...unread.attachments, ...next.attachments];
}
// Stop also ends the prompts that newer messages replaced.
function stopReplaced(sid) {
  for (const turn of replaced.get(sid) ?? []) closeEvent(sid, turn, "cancelled");
  replaced.delete(sid);
}

let canDescribe = false;
const menus = new Map();
// Sessions opened before the first supporting poll are asked for once it arrives.
const describeWaiting = new Set();
function describe(sessionId) {
  menus.delete(sessionId);
  describeWaiting.add(sessionId);
  flushDescribe();
}
function flushDescribe() {
  if (!canDescribe) return;
  for (const sessionId of describeWaiting) push({ type: "describe", chat_id: `acp:${sessionId}`, user_id: "acp" });
  describeWaiting.clear();
}

const wakes = new Map();
function cancelWake(sid) {
  const wake = wakes.get(sid);
  if (!wake) return false;
  wakes.delete(sid);
  clearTimeout(wake.timer);
  if (!v2 || !turns.has(sid)) finishPrompt(sid, wake.id, "cancelled");
  return true;
}

const turns = new Map();
const permissions = new Map();
const awaitingPermission = turn => [...permissions.values()].some(p => p.turn === turn);
const files = new Map();
function wakePollers() { while (waiters.length) waiters.shift()(); }
const push = (ev) => { queue.push(ev); wakePollers(); };
const waitForEvent = (ms, res) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); const i = waiters.indexOf(done); if (i >= 0) waiters.splice(i, 1); resolve(); };
  const timer = setTimeout(done, ms);
  waiters.push(done);
  // A relay that hung up is no longer polling.
  res.once("close", done);
});

// T3 Code closes a session after two idle minutes, and late results then wait. An empty info
// update counts as activity there. Only auto delivers late results in the session.
if (LATE_RESULTS === "auto") setInterval(() => {
  for (const [sessionId, { activeAt }] of sessions) {
    if (turns.has(sessionId) || wakes.has(sessionId) || Date.now() - activeAt >= KEEP_ALIVE_LIMIT_MS) continue;
    // Written directly, so it does not extend its own limit.
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "session_info_update" } } });
  }
}, KEEP_ALIVE_MS).unref();

function turnTimer(sid) {
  return setTimeout(() => endTurn(sid, "end_turn"), TURN_TIMEOUT_MS);
}

function endTurn(sid, stopReason, maybeReplaced = false) {
  const t = turns.get(sid);
  if (!t) return;
  clearTimeout(t.timer);
  clearTimeout(t.menuTimer);
  const wasWaiting = v2 && awaitingPermission(t);
  turns.delete(sid);
  for (const pending of permissions.values()) if (pending.turn === t) pending.cancel();
  // A cancelled prompt the relay has not picked up yet never reaches the agent.
  let unread;
  if (stopReason === "cancelled") for (let i = queue.length - 1; i >= 0; i--) if (queue[i].message_id === t.messageId) [unread] = queue.splice(i, 1);
  // A v2 state update belongs to the session. A delayed closure receipt must
  // never idle a newer prompt, so end foreground work synchronously.
  const finish = () => finishPrompt(sid, t.id, stopReason);
  if (maybeReplaced && t3 && (t.messages || unread))
    interrupted.set(sid, { turn: t, unread, timer: setTimeout(settleInterrupted, REPLACE_MS, sid) });
  else if (t.deferred) closeEvent(sid, t, stopReason, v2 ? undefined : finish);
  // An unclaimed notice still owns foreground work until delivery or expiry.
  if (v2 && wakes.has(sid)) {
    if (wasWaiting) running(sid);
  } else if (v2 || !t.deferred) finish();
}

// Match each text block separately. Only the marked field can supply a command.
function commandEnvelope(spec) {
  if (!spec) return null;
  const groups = spec.split("+").map(group => group.split(","));
  const fields = groups.flat();
  const names = fields.map(field => field.replace(/^@/, ""));
  if (fields.filter(field => field.startsWith("@")).length !== 1 ||
      new Set(names).size !== names.length || names.some(name => !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(name))) {
    throw new Error("Invalid --command-envelope: mark one unique tag with @");
  }
  // Context may contain literal placeholders like <cmd>, but never another envelope delimiter.
  const context = `(?:[^<]|<(?!\\s*(?:/\\s*)?(?:${names.join("|")})(?![a-zA-Z0-9_-])))*`;
  return groups.map(group => {
    const parts = group.map(field => {
      const marked = field.startsWith("@");
      const name = marked ? field.slice(1) : field;
      return `<${name}>${marked ? "([^<]*)" : context}</${name}>`;
    });
    return new RegExp(`^\\s*${parts.join("\\s*")}\\s*$`);
  });
}

function commandText(blocks, text) {
  if (!envelope || blocks.length !== envelope.length) return text;
  let request = "";
  for (const [i, block] of blocks.entries()) {
    if (block?.type !== "text" || typeof block.text !== "string") return text;
    const match = envelope[i].exec(block.text);
    if (!match) return text;
    if (match[1] !== undefined) request = match[1];
  }
  // Only an explicitly trusted, complete first line may precede the command.
  if (preamble) {
    request = request.replace(/^(?:[ \t]*\r?\n)+/, "");
    const firstLine = /^([^\r\n]*)\r?\n/.exec(request);
    if (firstLine?.[1] === preamble) request = request.slice(firstLine[0].length);
  }
  request = request.trim();
  if (!request || !/^![a-z0-9_-]+(?:\s|$)/i.test(request) || /[\r\n\u2028\u2029]/.test(request)) return text;
  // Permission words are configurable. Never expose a possible permission reply to server.ts.
  return /\s[a-km-z]{5}$/iu.test(request) ? text : request;
}

const SLASH = /^\/([a-z0-9_-]+)(?: [^\r\n\u2028\u2029]*)?$/;
const menuText = (sid, text) => menus.get(sid)?.has(SLASH.exec(text)[1]) ? "!" + text.slice(1) : text;

// A /name sent right after a session opens can beat the menu that says whether it is a
// command. Its turn holds it until the menu arrives, so ending the turn also drops it.
function releaseHeld(sid) {
  const turn = turns.get(sid);
  if (!turn?.held) return;
  clearTimeout(turn.menuTimer);
  const ev = turn.held;
  turn.held = undefined;
  turn.textReply = turn.replied = false;
  push({ ...ev, text: menuText(sid, ev.text) });
}

// Runs once the relay is polling, since it can take seconds to reconnect to a new adapter.
function limitHeld(sid) {
  const turn = turns.get(sid);
  if (!turn?.held) return;
  if (canDescribe) turn.menuTimer ??= setTimeout(() => releaseHeld(sid), MENU_WAIT_MS);
  else releaseHeld(sid);
}

function promptToEvent(sessionId, blocks) {
  const raw = blocks.flatMap(b => {
    if (b?.type === "text") return [b.text];
    // A link is data, even when its URI looks like a chat command.
    return v2 && b?.type === "resource_link" ? [`<${b.uri}>`] : [];
  }).join("\n");
  const text = blocks.length === 1 && SLASH.test(raw) ? menuText(sessionId, raw) : commandText(blocks, raw);
  const attachments = [];
  for (const b of blocks) {
    if (b?.type !== "image" || !b.data) continue;
    const id = rid();
    const file = path.join(MEDIA_DIR, id);
    fs.writeFileSync(file, Buffer.from(b.data, "base64"), { mode: 0o600 });
    files.set(id, file);
    for (const [old, p] of files) { if (files.size <= MAX_FILES) break; files.delete(old); fs.rm(p, () => {}); }
    // The extension lets the agent's Read tool open the file as an image.
    const ext = String(b.mimeType ?? "").match(/^image\/([a-z0-9]+)$/i)?.[1]?.toLowerCase().replace("jpeg", "jpg");
    attachments.push({ id, name: `image-${id}${ext ? `.${ext}` : ""}`, mime: b.mimeType, kind: "image", size: fs.statSync(file).size });
  }
  return { chat_id: `acp:${sessionId}`, message_id: rid(), user_id: "acp", user: "acp", text, ts: new Date().toISOString(), attachments };
}

// The relay has no originating session ID. Never guess between concurrent turns.
function requestPermission(body, res) {
  const { user_id, request_id, tool_name, description, input_preview } = body;
  if (user_id !== "acp" || turns.size !== 1 || res.destroyed ||
      typeof request_id !== "string" || !/^[a-km-z]{5}$/.test(request_id)) return {};
  const [sessionId, turn] = turns.entries().next().value;
  const id = `permission-${rid()}`;
  return new Promise((resolve) => {
    const finish = (behavior, cancel = false) => {
      if (!permissions.delete(id)) return;
      clearTimeout(timer);
      if (v2 && cancel) out({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } });
      if (v2 && turns.get(sessionId) === turn && !awaitingPermission(turn)) running(sessionId);
      res.off("close", closed);
      resolve(behavior ? { request_id, behavior } : {});
    };
    const closed = () => finish(undefined, true);
    const timer = setTimeout(closed, 120000);
    res.once("close", closed);
    if (v2 && !awaitingPermission(turn))
      update(sessionId, { sessionUpdate: "state_update", state: "requires_action" });
    permissions.set(id, { turn, finish, cancel: closed });
    out({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
      sessionId,
      toolCall: { toolCallId: id, kind: "other", title: `${tool_name}: ${description}`, rawInput: { preview: input_preview } },
      options: [
        { optionId: "allow", kind: "allow_once", name: "✓" },
        { optionId: "deny", kind: "reject_once", name: "✗" },
      ],
    } });
  });
}

function shutdown(code) {
  if (OWN_MEDIA_DIR) try { fs.rmSync(MEDIA_DIR, { recursive: true, force: true }); } catch {}
  process.exit(code);
}

// The ACP client owns this process: when it closes stdio, free the port and leave.
readline.createInterface({ input: process.stdin }).on("close", () => shutdown(0)).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (!m || typeof m !== "object") return;
  if (!("method" in m)) {
    const choice = m.result?.outcome;
    const valid = m.jsonrpc === "2.0" && !("error" in m) && choice?.outcome === "selected" &&
      (choice.optionId === "allow" || choice.optionId === "deny");
    permissions.get(m.id)?.finish(valid ? choice.optionId : undefined);
    return;
  }
  const p = m.params ?? {};
  if (v2 && ["session/prompt", "session/close", "session/set_config_option", "session/set_model"].includes(m.method)
      && !sessions.has(p.sessionId))
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "Inactive session" } });
  switch (m.method) {
    case "initialize": {
      v2 = Number.isInteger(p.protocolVersion) && p.protocolVersion >= 2;
      t3 = v2 && p.info?.name === "t3-code";
      const info = { name: "hermitd-relay-acp", version: "0.0.1", ...(name ? { title: name } : {}) };
      return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: v2 ? 2 : 1,
        ...(v2 ? { info, capabilities: { session: { prompt: { image: {} } } } } : {}),
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: false } }, authMethods: [], agentInfo: info } });
    }
    case "authenticate":
      return out({ jsonrpc: "2.0", id: m.id, result: {} });
    case "session/list":
      if (v2) return out({ jsonrpc: "2.0", id: m.id, result: { sessions: [...sessions.values()].map(s => s.info).filter(s => !p.cwd || s.cwd === p.cwd) } });
      break;
    case "session/close":
      if (!v2) break;
      cancelWake(p.sessionId);
      stopReplaced(p.sessionId);
      settleInterrupted(p.sessionId);
      endTurn(p.sessionId, "cancelled");
      sessions.delete(p.sessionId);
      describeWaiting.delete(p.sessionId);
      menus.delete(p.sessionId);
      return out({ jsonrpc: "2.0", id: m.id, result: {} });
    case "session/resume":
      if (!v2) break;
      if (p.replayFrom != null && p.replayFrom.type !== "start")
        return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Unsupported cursor" } });
      // fall through
    case "session/new":
    case "session/load": {
      const fresh = m.method === "session/new";
      const sessionId = fresh ? `s${rid()}` : p.sessionId;
      if (v2 && (typeof sessionId !== "string" || !sessionId.trim()))
        return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid session ID" } });
      if (v2) sessions.set(sessionId, {
        info: { sessionId, cwd: p.cwd },
        activeAt: Date.now(),
        // No transcript is retained. Remember retries for this active session only.
        submissions: sessions.get(sessionId)?.submissions ?? new Map(),
      });
      if (m.method === "session/resume") {
        if (p.replayFrom) update(sessionId, { sessionUpdate: "replay_complete" });
        const turn = turns.get(sessionId);
        const state = awaitingPermission(turn) ? "requires_action" : turn || wakes.has(sessionId) ? "running" : "idle";
        update(sessionId, { sessionUpdate: "state_update", state });
      }
      out({ jsonrpc: "2.0", id: m.id, result: fresh ? { sessionId, ...identity() } : identity() });
      return describe(sessionId);
    }
    case "session/prompt":
    {
      const session = sessions.get(p.sessionId);
      const key = p.idempotencyKey;
      if (v2 && key != null) {
        if (typeof key !== "string" || !key || [...key].length > 255)
          return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid idempotency key" } });
        const messageId = session.submissions.get(key);
        if (messageId) return out({ jsonrpc: "2.0", id: m.id, result: { messageId } });
      }
      const blocks = Array.isArray(p.prompt) ? p.prompt : [];
      if (v2 && blocks.some(b => b?.type === "resource_link" && (typeof b.uri !== "string" || !b.uri.trim())))
        return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid resource link" } });
      const ev = promptToEvent(p.sessionId, blocks);
      const wake = blocks.every(b => b?.type === "text") && /^!relay-wake ([A-Za-z0-9_-]{8,64})$/.exec(ev.text);
      // Only another wake supersedes a notice token.
      if (wake) cancelWake(p.sessionId);
      // The person's first line, without T3 Code's context. It labels a late answer and is never a command.
      const words = /<user_request>([^]*)<\/user_request>/.exec(ev.text)?.[1] ?? ev.text;
      const quote = words.split(/[\r\n]+/).map(line => line.trim()).find(line => line && !/^(<|\[T3 Code:)/.test(line))?.slice(0, 80) ?? "";
      if (!wake) {
        settleInterrupted(p.sessionId, ev);
        endTurn(p.sessionId, "cancelled");
      }
      if (v2) {
        if (key != null) session.submissions.set(key, ev.message_id);
        out({ jsonrpc: "2.0", id: m.id, result: { messageId: ev.message_id } });
        update(p.sessionId, { sessionUpdate: "user_message", messageId: ev.message_id, content: blocks });
        if (!turns.has(p.sessionId) && !wakes.has(p.sessionId)) running(p.sessionId);
      }
      if (wake) {
        const timer = setTimeout(() => cancelWake(p.sessionId), WAKE_TIMEOUT_MS);
        wakes.set(p.sessionId, { id: m.id, token: wake[1], timer });
        return;
      }
      const held = blocks.length === 1 && SLASH.test(ev.text) && !menus.has(p.sessionId) ? ev : undefined;
      turns.set(p.sessionId, { id: m.id, messageId: ev.message_id, held, quote, timer: server.listening ? turnTimer(p.sessionId) : undefined });
      if (!held) push(ev);
      else if (waiters.length) limitHeld(p.sessionId);
      return;
    }
    case "session/cancel":
      if (cancelWake(p.sessionId) && !v2) return;
      return endTurn(p.sessionId, "cancelled", true);
    default:
      if (name && m.method === "session/set_config_option" && p.configId === "model")
        return out({ jsonrpc: "2.0", id: m.id, result: identity() });
      if (name && m.method === "session/set_model")
        return out({ jsonrpc: "2.0", id: m.id, result: {} });
  }
  if (m.id !== undefined && m.method) out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
});

async function viaBridge(body, publication = false) {
  const res = await fetch(`${BRIDGE_URL}/send`, { method: "POST", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: JSON.stringify({ ...body, chat_id: OUT_ROUTE }) });
  // The bridge checks credentials before dispatch. A downstream error,
  // including an authentication error after a redirect, may follow a write.
  if (publication && res.status === 401 && !res.redirected) return { ok: false, error: "wait" };
  const result = res.ok ? { ...(await res.json()), via: "gateway_send" } : { ok: false, error: `bridge_http_${res.status}` };
  return publication && result.ok !== true ? { ok: false, error: "uncertain" } : result;
}

function stream(sessionId, message_id, text, mode = "chunk") {
  const chunk = { sessionUpdate: "agent_message_chunk", messageId: message_id, content: { type: "text", text: `${text ?? ""}\n\n` } };
  return new Promise((resolve, reject) => {
    const written = error => error ? reject(error) : resolve({ ok: true, message_id });
    if (mode === "chunk") return update(sessionId, chunk, written);
    // Queue the complete response before yielding to a new prompt.
    if (mode === "standalone") running(sessionId);
    update(sessionId, chunk);
    update(sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }, written);
  });
}

async function deliverLate(sid, b, publication = false) {
  const turn = turns.get(sid);
  const wait = { ok: false, error: "wait" };
  const messageId = publication ? `publication-${b.delivery_id}` : `result-${b.reply_to}`;
  if (!turn && b.contact_id === undefined) {
    if (LATE_RESULTS === "auto" && v2 && sessions.has(sid))
      return stream(sid, messageId, b.text, wakes.has(sid) ? "chunk" : "standalone");
    if (LATE_RESULTS !== "out-route") return wait;
    try {
      const result = await viaBridge({ text: b.text }, publication);
      return publication || result.ok === true ? result : wait;
    } catch (error) {
      if (error.cause?.code === "ECONNREFUSED") return wait;
      throw error;
    }
  }
  if (!turn?.deferred || b.contact_id !== turn.messageId) return wait;
  if (publication ? !turn.messages : b.reply_to === turn.messageId) return wait;
  return stream(sid, messageId, b.text);
}

const routes = {
  "GET /status": async () => ({ ok: true, kind: "acp", senders: "front_end", out_route: Boolean(OUT_ROUTE), open_turns: turns.size }),
  "GET /events": async (url, b, res) => {
    let gone = false;
    res.on("close", () => { gone = true; });
    canDescribe = res.req.headers["x-relay-describe"] === "1";
    flushDescribe();
    for (const sid of turns.keys()) limitHeld(sid);
    const lifecycle = res.req.headers["x-relay-lifecycle"] === "1";
    if (lifecycle) {
      for (const id of (res.req.headers["x-relay-closed"] ?? "").split(",")) {
        const closure = closures.get(decodeURIComponent(id));
        // A newer outcome for the same prompt is not confirmed by the receipt for the older one.
        if (closure?.sent) closure.confirm();
      }
    }
    if (!queue.length && !(lifecycle && closures.size)) await waitForEvent(Math.min(Number(url.searchParams.get("wait") ?? 25), 55) * 1000, res);
    // A poller that left keeps nothing: its events stay queued for the next one.
    if (gone) return null;
    const events = queue.splice(0);
    if (!lifecycle) return { events };
    for (const ev of events) {
      const turn = turns.get(ev.chat_id.slice(4));
      if (ev.message_id !== undefined && turn?.messageId === ev.message_id) {
        turn.deferred = ev.deferred = true;
        if (res.req.headers["x-relay-messages"] === "1") turn.messages = ev.conversation_messages = true;
      }
    }
    const closed = [];
    for (const closure of closures.values()) {
      closed.push(closure.event);
      closure.sent = true;
      if (closed.length === 64) break;
    }
    return { events: [...closed, ...events] };
  },
  "POST /describe": async (url, body) => {
    const sessionId = String(body.chat_id ?? "").slice(4);
    if (!sessionId || body.chat_id !== `acp:${sessionId}` || !Array.isArray(body.commands)
        || !body.commands.every(c => typeof c?.name === "string" && typeof c.description === "string")) {
      return { ok: false, error: "invalid_description" };
    }
    if (v2 && !sessions.has(sessionId)) return { ok: false, error: "inactive_session" };
    // Only chat commands become `!name`; a picked skill reaches the agent as typed `/name` text.
    menus.set(sessionId, new Set(body.commands.filter(c => c.kind !== "skill").map(c => c.name)));
    const availableCommands = body.commands.map(c => ({ name: c.name, description: c.description }));
    update(sessionId, { sessionUpdate: "available_commands_update", availableCommands });
    releaseHeld(sessionId);
    return { ok: true };
  },
  "POST /plan": async (url, b) => {
    const sid = String(b.chat_id ?? "").slice(4);
    if (!sid || b.chat_id !== `acp:${sid}` || !Array.isArray(b.items)
        || !b.items.every(i => typeof i?.text === "string" && i.text.trim() && ["pending", "in_progress", "completed"].includes(i.status)))
      return { ok: false, error: "invalid_plan" };
    const entries = b.items.map(i => ({ content: i.text, priority: "medium", status: i.status }));
    if (v2 && !sessions.has(sid)) return { ok: false, error: "inactive_session" };
    const idle = !turns.has(sid) && !wakes.has(sid);
    // Like a late result, an update between prompts needs v2 and the default --late-results=auto.
    if (idle && !(v2 && LATE_RESULTS === "auto")) return { ok: false, error: "no_open_turn" };
    if (idle) running(sid);
    // One ID for the whole session, so the client replaces the list instead of adding another.
    update(sid, v2 ? { sessionUpdate: "plan_update", plan: { type: "items", planId: "tasks", entries } } : { sessionUpdate: "plan", entries });
    if (idle) update(sid, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    return { ok: true };
  },
  "POST /permission": (url, body, res) => requestPermission(body, res),
  "POST /publish": (url, b) => {
    if (typeof b.chat_id !== "string" || !b.chat_id.startsWith("acp:") || !b.chat_id.slice(4) ||
        typeof b.delivery_id !== "string" || !/^[a-f0-9]{64}$/.test(b.delivery_id) ||
        typeof b.text !== "string" || !b.text.trim() || Buffer.byteLength(b.text) > 65536 ||
        Object.keys(b).some(key => !["chat_id", "delivery_id", "contact_id", "text"].includes(key)))
      return { ok: false, error: "invalid_publication" };
    // Until the relay hears about a stop, this could be an answer the stop cancelled.
    if ([...closures.values()].some(c => c.stopped && !c.sent && c.event.chat_id === b.chat_id)) return { ok: false, error: "wait" };
    return deliverLate(b.chat_id.slice(4), b, true);
  },
  "POST /send": async (url, b) => {
    const sid = String(b.chat_id ?? "").replace(/^acp:/, "");
    if ((b.final !== undefined && typeof b.final !== "boolean") ||
        (b.final && (!b.reply_to || b.chat_id !== `acp:${sid}` || b.thread_id != null || b.late || Object.hasOwn(b, "wake")
          || typeof b.text !== "string" || !b.text.trim() || (b.files !== undefined && (!Array.isArray(b.files) || b.files.length)))))
      return { ok: false, error: "invalid_final" };
    if (Object.hasOwn(b, "wake")) {
      const wake = wakes.get(sid);
      if (!wake || b.chat_id !== `acp:${sid}` || b.wake !== wake.token) return { ok: false, error: "no_wake_turn" };
      wakes.delete(sid);
      clearTimeout(wake.timer);
      if (v2) return stream(sid, `m${rid()}`, b.text, turns.has(sid) ? "chunk" : "wake");
      try {
        const receipt = await stream(sid, `m${rid()}`, b.text);
        finishPrompt(sid, wake.id, "end_turn");
        return receipt;
      } catch (error) {
        finishPrompt(sid, wake.id, "cancelled");
        throw error;
      }
    }
    const hasFiles = Array.isArray(b.files) && b.files.length > 0;
    if (b.late === true) {
      if (!b.reply_to || hasFiles || b.thread_id || b.chat_id !== `acp:${sid}`) return { ok: false, error: "wait" };
      return deliverLate(sid, b);
    }
    const turn = turns.get(sid);
    if (b.reply_to != null && b.reply_to !== turn?.messageId) return { ok: false, error: "stale_reply" };
    const notice = b.notice === true && b.reply_to == null;
    if (!turn || hasFiles) {
      if (!OUT_ROUTE) return { ok: false, error: turn ? "files_need_out_route" : "no_open_turn_and_no_out_route" };
      const r = await viaBridge(b);
      // Only a delivered reply lets the Stop hook end the turn.
      if (r.ok && turn && !notice && turns.get(sid) === turn) turn.replied = true;
      return r;
    }
    const receipt = await stream(sid, `m${rid()}`, b.text);
    if (!notice && turns.get(sid) === turn) {
      turn.textReply = turn.replied = true;
      if (b.final === true && b.reply_to === turn.messageId) endTurn(sid, "end_turn");
    }
    return receipt;
  },
  // The Stop hook fires after every agent turn, including turns that served another chat, so
  // only turns that got a reply end here; an unanswered one waits for --turn-timeout-s.
  // The agent has not seen a held prompt, so nothing has answered it yet.
  "POST /idle": async () => { const done = [...turns].filter(([, t]) => t.replied && !t.held).map(([sid]) => sid); for (const sid of done) endTurn(sid, "end_turn"); return { ok: true, ended: done.length }; },
  "POST /edit": async () => ({ ok: false, error: "edit_not_supported_over_acp" }),
  "POST /react": async () => ({ ok: false, error: "react_not_supported_over_acp" }),
  "GET /attachment": async (url, b, res) => {
    const file = files.get(url.searchParams.get("id") ?? "");
    if (!file) return { status: 404 };
    res.writeHead(200, { "content-type": "application/octet-stream" });
    fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
    return null;
  },
};

const server = http.createServer(async (req, res) => {
  try {
    if (!SECRET || req.headers.authorization !== `Bearer ${SECRET}`) { res.writeHead(401).end(); return; }
    const url = new URL(req.url ?? "/", "http://acp");
    const h = routes[`${req.method} ${url.pathname}`];
    if (!h) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const o = await h(url, raw ? JSON.parse(raw) : {}, res);
    if (o === null) return;
    if (o.status) { res.writeHead(o.status).end(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
  } catch {
    if (!res.headersSent) res.writeHead(500).end();
  }
});
// A prompt queued during bind retries cannot be served until the listener is ready.
server.once("listening", () => {
  for (const [sid, turn] of turns) turn.timer ??= turnTimer(sid);
});
// acpx may run a short-lived probe of this agent next to the real session; retry while it
// still holds the port.
const listenLimit = process.env.HERMITD_RELAY_TEST_BIND_ATTEMPTS === "2" ? 2 : 30;
let listenTries = 0;
server.on("error", (e) => {
  if (e.code === "EADDRINUSE" && ++listenTries < listenLimit) { setTimeout(() => server.listen(PORT, HOST), 1000); return; }
  process.stderr.write(`hermitd-relay-acp: ${e}\n`);
  shutdown(1);
});
server.listen(PORT, HOST);
