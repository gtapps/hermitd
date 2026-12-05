#!/usr/bin/env bun
/**
 * Posts task events to the connector's trusted server, which pushes them to the person's
 * subscribed apps. `lib/tasks.ts` starts it detached after a task write, so the write never
 * waits on the socket; every failure here is silent.
 *
 *   bun connector-task-event.ts '<json array of {chat_id, name, data}>'
 */

export {};

const socket = process.env.HERMIT_CONNECTOR_SOCKET;
let events: unknown[] = [];
try { events = JSON.parse(process.argv[2] ?? '[]'); } catch {}
if (socket && Array.isArray(events)) {
  for (const event of events) {
    try {
      const res = await fetch('http://connector/task-events', {
        unix: socket, method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(event), signal: AbortSignal.timeout(5_000),
      });
      await res.body?.cancel();
    } catch {}
  }
}
