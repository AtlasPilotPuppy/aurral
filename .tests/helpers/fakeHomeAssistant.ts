import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";

type Attributes = Record<string, unknown>;
type Entity = { state: string; attributes: Attributes; lastUpdated: number };

export type ServiceCall = {
  domain: string;
  service: string;
  entityId: string | undefined;
  data: Record<string, unknown>;
};

export async function startFakeHomeAssistant(token = "good-token") {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/api/websocket" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const entities = new Map<string, Entity>();
  const calls: ServiceCall[] = [];
  const sessions = new Set<{
    ws: WebSocket;
    subscribeId: number | null;
    filter: Set<string> | null;
  }>();
  let failCalls: string | null = null;
  let holdCalls = false;
  let inFlight = 0;
  let maxInFlight = 0;
  const held: Array<() => void> = [];
  const callWaiters: { count: number; resolve: () => void }[] = [];
  let connections = 0;
  let answerPings = true;
  const waiters: { count: number; resolve: () => void }[] = [];
  const settleWaiters = () => {
    for (const waiter of [...waiters]) {
      if (sessions.size !== waiter.count) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  };

  const compressed = (entity: Entity) => ({
    s: entity.state,
    a: entity.attributes,
    lu: entity.lastUpdated / 1000,
  });

  server.on("connection", (ws) => {
    connections += 1;
    const session = { ws, subscribeId: null as number | null, filter: null as Set<string> | null };
    sessions.add(session);
    settleWaiters();
    ws.on("close", () => {
      sessions.delete(session);
      settleWaiters();
    });
    ws.send(JSON.stringify({ type: "auth_required", ha_version: "2026.12.0" }));
    let authed = false;
    ws.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown> & { id?: number };
      if (!authed) {
        if (message.type === "auth" && message.access_token === token) {
          authed = true;
          ws.send(JSON.stringify({ type: "auth_ok", ha_version: "2026.12.0" }));
        } else {
          ws.send(JSON.stringify({ type: "auth_invalid", message: "Invalid access token" }));
        }
        return;
      }
      const id = message.id;
      if (message.type === "ping") {
        if (answerPings) ws.send(JSON.stringify({ id, type: "pong" }));
      } else if (message.type === "subscribe_entities") {
        session.subscribeId = id ?? null;
        const wanted = message.entity_ids;
        session.filter = Array.isArray(wanted) ? new Set(wanted as string[]) : null;
        ws.send(JSON.stringify({ id, type: "result", success: true, result: null }));
        const added = Object.fromEntries(
          [...entities]
            .filter(([entityId]) => !session.filter || session.filter.has(entityId))
            .map(([entityId, entity]) => [entityId, compressed(entity)]),
        );
        ws.send(JSON.stringify({ id, type: "event", event: { a: added } }));
      } else if (message.type === "call_service") {
        const target = message.target as { entity_id?: string } | undefined;
        calls.push({
          domain: String(message.domain),
          service: String(message.service),
          entityId: target?.entity_id,
          data: (message.service_data as Record<string, unknown>) ?? {},
        });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const reply = () => {
          inFlight -= 1;
          ws.send(
            failCalls
              ? JSON.stringify({
                  id,
                  type: "result",
                  success: false,
                  error: { message: failCalls },
                })
              : JSON.stringify({ id, type: "result", success: true, result: { context: {} } }),
          );
        };
        if (holdCalls) held.push(reply);
        else reply();
        for (const waiter of [...callWaiters]) {
          if (calls.length < waiter.count) continue;
          callWaiters.splice(callWaiters.indexOf(waiter), 1);
          waiter.resolve();
        }
      } else if (message.type === "get_states") {
        ws.send(
          JSON.stringify({
            id,
            type: "result",
            success: true,
            result: [...entities].map(([entityId, entity]) => ({
              entity_id: entityId,
              state: entity.state,
              attributes: entity.attributes,
            })),
          }),
        );
      }
    });
  });

  const push = (entityId: string, event: unknown) => {
    for (const session of sessions) {
      if (session.subscribeId === null) continue;
      if (session.filter && !session.filter.has(entityId)) continue;
      session.ws.send(JSON.stringify({ id: session.subscribeId, type: "event", event }));
    }
  };

  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    connections: () => connections,
    clients: () => sessions.size,
    whenClients: (count: number) =>
      new Promise<void>((resolve) => {
        if (sessions.size === count) resolve();
        else waiters.push({ count, resolve });
      }),
    setEntity(entityId: string, state: string, attributes: Attributes = {}) {
      const previous = entities.get(entityId);
      const next: Entity = { state, attributes, lastUpdated: Date.now() };
      entities.set(entityId, next);
      if (!previous) return;
      const removed = Object.keys(previous.attributes).filter((key) => !(key in attributes));
      const changed = Object.fromEntries(
        Object.entries(attributes).filter(
          ([key, value]) => JSON.stringify(previous.attributes[key]) !== JSON.stringify(value),
        ),
      );
      push(entityId, {
        c: {
          [entityId]: {
            "+": {
              ...(state !== previous.state && { s: state }),
              ...(Object.keys(changed).length > 0 && { a: changed }),
              lu: next.lastUpdated / 1000,
            },
            ...(removed.length > 0 && { "-": { a: removed } }),
          },
        },
      });
    },
    removeEntity(entityId: string) {
      entities.delete(entityId);
      push(entityId, { r: [entityId] });
    },
    failServiceCalls(message: string | null) {
      failCalls = message;
    },
    holdServiceCalls(hold: boolean) {
      holdCalls = hold;
      if (!hold) while (held.length) held.shift()?.();
    },
    releaseServiceCall() {
      held.shift()?.();
    },
    whenCalls: (count: number) =>
      new Promise<void>((resolve) => {
        if (calls.length >= count) resolve();
        else callWaiters.push({ count, resolve });
      }),
    maxInFlight: () => maxInFlight,
    ignorePings() {
      answerPings = false;
    },
    dropConnections() {
      for (const session of sessions) session.ws.terminate();
    },
    async stop() {
      for (const session of sessions) session.ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
