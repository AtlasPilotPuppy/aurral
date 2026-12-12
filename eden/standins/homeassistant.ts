import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import { WebSocketServer, type WebSocket } from "ws";

// Home Assistant with Music Assistant behind it, reduced to three media players. Like a
// real speaker, a player fetches the link Aurral hands it, so a signed link that Aurral
// would refuse shows up here as a failed fetch. Time passes at the pace of a clock on
// the wall, and `/__eden/*` is how a journey looks at what happened and breaks things.

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.EDEN_HA_TOKEN || "eden-token";
// Aurral records a play only for a track over 30 seconds, so a track here is just over.
const TRACK_SECONDS = Number(process.env.EDEN_HA_TRACK_SECONDS || 32);

const PLAYERS = {
  "media_player.eden_kitchen": { name: "Kitchen", kind: "player" },
  "media_player.eden_whole_home": { name: "Whole home", kind: "group" },
  "media_player.eden_tv": { name: "TV", kind: null },
} as const;
type PlayerId = keyof typeof PLAYERS;
const isPlayerId = (value: string): value is PlayerId => Object.hasOwn(PLAYERS, value);

type Player = {
  state: "idle" | "playing" | "paused";
  queue: string[];
  index: number;
  position: number;
  positionAt: number;
  volume: number;
  muted: boolean;
  repeat: string;
};

const fresh = (): Player => ({
  state: "idle",
  queue: [],
  index: 0,
  position: 0,
  positionAt: Date.now(),
  volume: 0.5,
  muted: false,
  repeat: "off",
});

const players = new Map<PlayerId, Player>(
  Object.keys(PLAYERS)
    .filter(isPlayerId)
    .map((id) => [id, fresh()]),
);
const calls: { domain: string; service: string; entityId: string | null; data: unknown }[] = [];
const fetches: { path: string; status: number }[] = [];
type Session = { ws: WebSocket; subscribeId: number | null; filter: Set<string> | null };
const sessions = new Set<Session>();
let offlineUntil = 0;
const ends = new Map<PlayerId, NodeJS.Timeout>();

const here = (player: Player) =>
  player.state === "playing"
    ? Math.min(TRACK_SECONDS, player.position + (Date.now() - player.positionAt) / 1000)
    : player.position;

function attributesOf(id: PlayerId, player: Player) {
  const { name, kind } = PLAYERS[id];
  const current = player.queue[player.index];
  return {
    friendly_name: name,
    volume_level: player.volume,
    is_volume_muted: player.muted,
    repeat: player.repeat,
    ...(kind && { mass_player_type: kind }),
    ...(current &&
      player.state !== "idle" && {
        media_content_id: current,
        media_duration: TRACK_SECONDS,
        media_position: player.position,
        media_position_updated_at: new Date(player.positionAt).toISOString(),
      }),
  };
}

const compressed = (id: PlayerId, player: Player) => ({
  s: player.state,
  a: attributesOf(id, player),
  lu: Date.now() / 1000,
});

function publish(id: PlayerId) {
  const player = players.get(id);
  if (!player) return;
  // A full replacement of the attributes: whatever is no longer there is removed.
  const event = {
    c: {
      [id]: {
        "+": compressed(id, player),
        "-": {
          a: [
            "media_content_id",
            "media_duration",
            "media_position",
            "media_position_updated_at",
          ].filter((key) => !(key in attributesOf(id, player))),
        },
      },
    },
  };
  for (const session of sessions) {
    if (session.subscribeId === null || (session.filter && !session.filter.has(id))) continue;
    session.ws.send(JSON.stringify({ id: session.subscribeId, type: "event", event }));
  }
}

// What a speaker does with a link: ask for the audio and look at the answer.
async function fetchCurrent(player: Player) {
  const url = player.queue[player.index];
  if (!url) return;
  const response = await fetch(url, { headers: { range: "bytes=0-1023" } }).catch(() => null);
  fetches.push({ path: new URL(url).pathname, status: response?.status ?? 0 });
  await response?.body?.cancel().catch(() => {});
}

function arm(id: PlayerId) {
  clearTimeout(ends.get(id));
  const player = players.get(id);
  if (!player || player.state !== "playing") return;
  const timer = setTimeout(() => void finished(id), (TRACK_SECONDS - here(player)) * 1000);
  timer.unref();
  ends.set(id, timer);
}

async function begin(id: PlayerId, index: number, position = 0) {
  const player = players.get(id);
  if (!player) return;
  player.index = index;
  player.position = position;
  player.positionAt = Date.now();
  player.state = player.queue[index] ? "playing" : "idle";
  if (player.state === "idle") player.queue = [];
  arm(id);
  publish(id);
  await fetchCurrent(player);
}

async function finished(id: PlayerId) {
  const player = players.get(id);
  if (player) await begin(id, player.index + 1);
}

function setTime(id: PlayerId, player: Player, state: Player["state"], position: number) {
  player.position = position;
  player.positionAt = Date.now();
  player.state = state;
  arm(id);
  publish(id);
}

const numberOf = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

async function controlPlayer(
  id: PlayerId,
  player: Player,
  service: string,
  data: Record<string, unknown>,
) {
  const now = here(player);
  const actions: Record<string, () => void | Promise<void>> = {
    media_play: () => setTime(id, player, "playing", now),
    media_pause: () => setTime(id, player, "paused", now),
    media_seek: () => setTime(id, player, player.state, numberOf(data.seek_position, 0)),
    media_next_track: () => begin(id, player.index + 1),
    media_previous_track: () => begin(id, Math.max(0, player.index - 1)),
    volume_set: () => {
      player.volume = numberOf(data.volume_level, player.volume);
      publish(id);
    },
    volume_mute: () => {
      player.muted = data.is_volume_muted === true;
      publish(id);
    },
    repeat_set: () => {
      player.repeat = typeof data.repeat === "string" ? data.repeat : "off";
      publish(id);
    },
  };
  await actions[service]?.();
}

const playMedia = v.object({
  media_id: v.array(v.string()),
  enqueue: v.picklist(["replace", "next", "add"]),
});

async function callService(domain: string, service: string, id: PlayerId, data: unknown) {
  const player = players.get(id);
  if (!player) return;
  const parsed = v.safeParse(playMedia, data);
  if (domain === "music_assistant" && service === "play_media" && parsed.success) {
    const { media_id: urls, enqueue } = parsed.output;
    if (enqueue === "replace" || player.state === "idle") {
      player.queue = urls;
      await begin(id, 0);
    } else if (enqueue === "next") {
      player.queue.splice(player.index + 1, 0, ...urls);
    } else {
      player.queue.push(...urls);
    }
    return;
  }
  const record = v.safeParse(v.record(v.string(), v.unknown()), data);
  await controlPlayer(id, player, service, record.success ? record.output : {});
}

const message = v.looseObject({
  id: v.optional(v.number()),
  type: v.string(),
  access_token: v.optional(v.string()),
  entity_ids: v.optional(v.array(v.string())),
  domain: v.optional(v.string()),
  service: v.optional(v.string()),
  service_data: v.optional(v.unknown()),
  target: v.optional(v.looseObject({ entity_id: v.optional(v.string()) })),
});

type Message = v.InferOutput<typeof message>;
type Handler = (session: Session, request: Message, reply: (body: unknown) => void) => void;

const HANDLERS: Record<string, Handler> = {
  ping: (_session, { id }, reply) => reply({ id, type: "pong" }),
  subscribe_entities(session, { id, entity_ids: wanted }, reply) {
    session.subscribeId = id ?? null;
    session.filter = wanted ? new Set(wanted) : null;
    reply({ id, type: "result", success: true, result: null });
    const added = Object.fromEntries(
      [...players]
        .filter(([entityId]) => !session.filter || session.filter.has(entityId))
        .map(([entityId, player]) => [entityId, compressed(entityId, player)]),
    );
    reply({ id, type: "event", event: { a: added } });
  },
  get_states(_session, { id }, reply) {
    const states = [...players].map(([entityId, player]) => ({
      entity_id: entityId,
      state: player.state,
      attributes: attributesOf(entityId, player),
    }));
    const lamp = { entity_id: "light.eden_lamp", state: "off", attributes: {} };
    reply({ id, type: "result", success: true, result: [...states, lamp] });
  },
  call_service(_session, request, reply) {
    const { id, domain = "", service = "", service_data: data = {} } = request;
    const entityId = request.target?.entity_id ?? "";
    calls.push({ domain, service, entityId, data });
    reply({ id, type: "result", success: true, result: { context: {} } });
    if (isPlayerId(entityId)) void callService(domain, service, entityId, data);
  },
};

function handleSocket(ws: WebSocket) {
  if (Date.now() < offlineUntil) {
    ws.terminate();
    return;
  }
  const session: Session = { ws, subscribeId: null, filter: null };
  sessions.add(session);
  ws.on("close", () => sessions.delete(session));
  const reply = (body: unknown) => ws.send(JSON.stringify(body));
  reply({ type: "auth_required", ha_version: "2026.12.0" });
  let authed = false;
  ws.on("message", (raw) => {
    const parsed = v.safeParse(message, JSON.parse(raw.toString()));
    if (!parsed.success) return;
    if (authed) {
      HANDLERS[parsed.output.type]?.(session, parsed.output, reply);
      return;
    }
    authed = parsed.output.access_token === TOKEN;
    reply(
      authed
        ? { type: "auth_ok", ha_version: "2026.12.0" }
        : { type: "auth_invalid", message: "Invalid access token" },
    );
  });
}

const json = (response: ServerResponse, body: unknown, status = 200) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
};

const outage = v.object({ seconds: v.number() });

// A Home Assistant restart: every connection drops and new ones are refused for a while.
async function handleControl(request: IncomingMessage, response: ServerResponse) {
  if (request.method === "GET") {
    json(response, { calls, fetches });
    return;
  }
  const { seconds } = v.parse(outage, JSON.parse((await text(request)) || "{}"));
  offlineUntil = Date.now() + seconds * 1000;
  for (const session of sessions) session.ws.terminate();
  json(response, { offlineUntil });
}

const server = createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://eden.invalid");
  if (pathname === "/__eden/state") {
    void handleControl(request, response);
  } else if (pathname === "/api/") {
    json(response, { message: "API running." });
  } else {
    response.writeHead(404).end();
  }
});

new WebSocketServer({ server, path: "/api/websocket" }).on("connection", handleSocket);
server.listen(PORT, "127.0.0.1");
