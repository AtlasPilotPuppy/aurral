import assert from "node:assert/strict";
import { afterAll, describe, test } from "vite-plus/test";
import { WebSocketServer, type WebSocket } from "ws";
import {
  PLAYER_CONNECT_VERSION,
  type ConnectCommand,
  type ConnectCommandOutcome,
  type ConnectDeviceSummary,
  type ConnectPlayerState,
  type ConnectTrack,
  type PlayerConnectChannelPayload,
} from "../lib/playerConnect.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";
import { fakeSpeakerSink } from "./helpers/fakeSpeakerSink.ts";
import type { SpeakerMedia } from "../backend/services/speakers/speakerTypes.ts";

const [
  state,
  { createPlayerConnectRegistry },
  { SpeakerHost },
  { PlayerLink },
  { resolveSignedMediaUser },
  { userOps },
] = await setupIsolatedBackend(
  "speaker-player-link",
  () => import("../backend/services/playerConnectService.ts"),
  () => import("../backend/services/speakers/speakerHost.ts"),
  () => import("../backend/services/speakers/playerLink.ts"),
  () => import("../backend/services/speakers/signedUrl.ts"),
  () => import("../backend/db/helpers/index.ts"),
);

const ana = userOps.createUser("ana", "x", "user", null);
const ben = userOps.createUser("ben", "x", "user", null);
assert.ok(ana && ben);

const cleanups: (() => unknown)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await cleanupIsolatedState(state);
});

type Sent = {
  type: string;
  requestId: string;
  id: string;
  mode?: string;
  items: [SpeakerMedia, SpeakerMedia];
  action?: { type: string };
};

// The player process: it says which speakers it has, and records what it is asked to play.
async function fakePlayer(port = 0) {
  const server = new WebSocketServer({ port, host: "127.0.0.1" });
  await new Promise((resolve) => server.once("listening", resolve));
  const received: Sent[] = [];
  const sockets = new Set<WebSocket>();
  let refusal: string | null = null;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      received.push(message);
      socket.send(
        JSON.stringify({
          type: "reply",
          requestId: message.requestId,
          ok: !refusal,
          ...(refusal && { error: refusal }),
        }),
      );
    });
    socket.send(JSON.stringify({ type: "devices", devices: [{ id: "edifier", name: "Edifier" }] }));
    socket.send(JSON.stringify({ type: "state", id: "edifier", snapshot: snapshot() }));
  });
  const close = async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  };
  cleanups.push(close);
  return {
    port: (server.address() as { port: number }).port,
    received,
    refuse: (error: string | null) => (refusal = error),
    say: (message: object) => {
      for (const socket of sockets) socket.send(JSON.stringify(message));
    },
    close,
  };
}

const snapshot = (extra: Record<string, unknown> = {}) => ({
  available: true,
  status: "idle",
  mediaPath: null,
  position: 0,
  duration: 0,
  volume: 0.5,
  muted: false,
  repeat: "off",
  ...extra,
});

const track = (id: string, extra: Partial<ConnectTrack> = {}): ConnectTrack => ({
  entryId: `browser-${id}`,
  id,
  title: `Song ${id}`,
  artist: "Artist",
  album: "Album",
  src: `/library/stream/album-1/${id}`,
  artwork: null,
  durationMs: 200_000,
  recordHistory: true,
  ...extra,
});

const preview = (title: string) =>
  track(title, {
    title,
    src: `/api/deezer/preview?artist=Artist&track=${title}`,
    isPreview: true,
  });

async function until<T>(read: () => T | undefined | false | null): Promise<T> {
  for (let tries = 0; tries < 400; tries += 1) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

async function setup(port: number) {
  const sent: { clientId: string; payload: PlayerConnectChannelPayload }[] = [];
  const holder: { host: InstanceType<typeof SpeakerHost> | null } = { host: null };
  const registry = createPlayerConnectRegistry((clientId, payload) => {
    sent.push({ clientId, payload: holder.host?.decorate(payload) ?? payload });
    return true;
  });
  const host = new SpeakerHost({
    registry,
    send: (clientId, payload) => {
      sent.push({ clientId, payload });
      return true;
    },
    media: { url: () => "http://aurral.lan/unused", unavailableReason: () => "no HA address" },
    recorder: { nowPlaying: () => {}, played: () => {} },
  });
  holder.host = host;
  const link = new PlayerLink({
    url: `ws://127.0.0.1:${port}`,
    reconnectMs: 20,
    onSinks: (sinks) => host.setSinks(sinks, "player"),
  });
  link.start();
  cleanups.push(() => {
    link.stop();
    host.close();
  });

  const deliver = (clientId: string, userId: number, message: unknown) =>
    host.handleMessage(clientId, userId, message) ||
    registry.handleMessage(clientId, userId, message);
  const hello = (clientId: string, userId: number) =>
    deliver(clientId, userId, {
      type: "player_hello",
      version: PLAYER_CONNECT_VERSION,
      writerId: clientId,
      name: `Browser ${clientId}`,
      kind: "web",
      canSetVolume: true,
      outputLabel: null,
    });
  const roster = (clientId: string): ConnectDeviceSummary[] =>
    sent
      .flatMap((entry) =>
        entry.clientId === clientId && entry.payload.type === "player_roster"
          ? [entry.payload.devices]
          : [],
      )
      .at(-1) ?? [];
  const speaker = (clientId: string) =>
    roster(clientId).find((device) => device.clientId === "speaker:snapcast.edifier");
  let requests = 0;
  const run = async (clientId: string, userId: number, command: ConnectCommand) => {
    const requestId = `r${(requests += 1)}`;
    deliver(clientId, userId, {
      type: "player_command",
      requestId,
      targetClientId: "speaker:snapcast.edifier",
      command,
    });
    return until(() =>
      sent
        .map((entry) => entry.payload)
        .find(
          (payload) => payload.type === "player_command_result" && payload.requestId === requestId,
        ),
    ) as Promise<ConnectCommandOutcome>;
  };
  const latest = (clientId: string): ConnectPlayerState | undefined =>
    sent
      .flatMap((entry) =>
        entry.clientId === clientId && entry.payload.type === "player_state"
          ? [entry.payload.state]
          : [],
      )
      .at(-1);
  const attach = (clientId: string, userId: number) =>
    deliver(clientId, userId, {
      type: "player_attach",
      targetClientId: "speaker:snapcast.edifier",
    });
  return { host, link, sent, hello, roster, speaker, run, latest, attach };
}

const signedUser = (url: string) => {
  const parsed = new URL(url, "http://aurral.invalid");
  return resolveSignedMediaUser(parsed.pathname, Object.fromEntries(parsed.searchParams));
};

const loads = (received: Sent[]) => received.filter((message) => message.type === "load");

describe("player speakers", () => {
  test("every user sees the player's speakers and plays them without pairing", async () => {
    const player = await fakePlayer();
    const app = await setup(player.port);
    app.hello("ws_a", ana.id);
    app.hello("ws_b", ben.id);
    await until(() => app.speaker("ws_a")?.hosted?.available);
    assert.equal(app.speaker("ws_b")?.name, "Edifier");

    const outcome = await app.run("ws_a", ana.id, {
      type: "play_queue",
      tracks: [track("1"), track("2")],
    });
    assert.equal(outcome.ok, true);
    const load = await until(() => loads(player.received)[0]);
    assert.equal(load.id, "edifier");
    assert.equal(load.mode, "replace");
    // Relative to Aurral: the player adds the address it reaches Aurral at.
    assert.ok(load.items[0].url.startsWith("/api/library/stream/album-1/1?"));
    assert.equal(signedUser(load.items[0].url)?.id, ana.id);

    // What one person started, the other sees and controls.
    app.attach("ws_b", ben.id);
    player.say({
      type: "state",
      id: "edifier",
      snapshot: snapshot({ status: "playing", mediaPath: load.items[1].mediaPath, position: 7 }),
    });
    const seen = await until(() => {
      const now = app.latest("ws_b");
      return now?.isPlaying && now;
    });
    assert.equal(seen.currentTrack?.title, "Song 2");
    assert.ok(seen.position >= 7);

    await app.run("ws_b", ben.id, { type: "pause" });
    await until(() =>
      player.received.find(
        (message) => message.type === "control" && message.action?.type === "pause",
      ),
    );
  });

  test("a song that isn't downloaded plays whole, with its clip as the fallback", async () => {
    const player = await fakePlayer();
    const app = await setup(player.port);
    app.hello("ws_a", ana.id);
    await until(() => app.speaker("ws_a")?.hosted?.available);

    const outcome = await app.run("ws_a", ana.id, {
      type: "play_queue",
      tracks: [preview("One"), preview("Two")],
    });
    assert.deepEqual(outcome.ok && outcome.result, { skipped: 0 });
    const load = await until(() => loads(player.received)[0]);
    const [one, two] = load.items;
    const full = new URL(one.url, "http://aurral.invalid");
    assert.equal(full.pathname, "/api/previews");
    assert.equal(full.searchParams.get("trackName"), "One");
    assert.equal(full.searchParams.get("artistName"), "Artist");
    assert.ok(one.fallbackUrl?.startsWith("/api/deezer/preview?"));
    assert.equal(signedUser(one.url)?.id, ana.id);
    assert.equal(signedUser(one.fallbackUrl ?? "")?.id, ana.id);
    // Two previews share a path, so the player must still be able to tell them apart.
    assert.notEqual(one.mediaPath, two.mediaPath);

    // The link is for that one song.
    full.searchParams.set("trackName", "Something else");
    assert.equal(signedUser(`${full.pathname}${full.search}`), null);
  });

  test("a song queued twice shows the place that is actually playing", async () => {
    const player = await fakePlayer();
    const app = await setup(player.port);
    app.hello("ws_a", ana.id);
    await until(() => app.speaker("ws_a")?.hosted?.available);
    await app.run("ws_a", ana.id, {
      type: "play_queue",
      tracks: [track("1"), track("2"), track("1"), track("2")],
    });
    const first = await until(() => loads(player.received)[0]);
    app.attach("ws_a", ana.id);
    await app.run("ws_a", ana.id, { type: "skip_to", playbackIndex: 2 });
    const skipped = await until(() => loads(player.received)[1]);
    // The speaker still reports the old song for a moment, then the one asked for.
    const report = (mediaPath: string) =>
      player.say({
        type: "state",
        id: "edifier",
        snapshot: snapshot({ status: "playing", mediaPath }),
      });
    report(first.items[0].mediaPath);
    report(skipped.items[0].mediaPath);
    await until(() => app.latest("ws_a")?.currentIndex === 2);
    assert.equal(app.latest("ws_a")?.currentTrack?.title, "Song 1");
  });

  test("what the player refuses reaches whoever asked", async () => {
    const player = await fakePlayer();
    const app = await setup(player.port);
    app.hello("ws_a", ana.id);
    app.attach("ws_a", ana.id);
    await until(() => app.speaker("ws_a")?.hosted?.available);
    app.attach("ws_a", ana.id);
    player.refuse("Edifier is not connected");

    await app.run("ws_a", ana.id, { type: "play_queue", tracks: [track("1")] });
    await until(() => app.latest("ws_a")?.playbackError?.includes("is not connected"));
  });

  test("a player restart keeps the speaker listed, unavailable in between", async () => {
    const first = await fakePlayer();
    const app = await setup(first.port);
    app.hello("ws_a", ana.id);
    await until(() => app.speaker("ws_a")?.hosted?.available);

    await first.close();
    await until(() => app.speaker("ws_a")?.hosted?.available === false);
    const refused = await app.run("ws_a", ana.id, { type: "pause" });
    assert.match(refused.error ?? "", /unavailable/);

    await fakePlayer(first.port);
    await until(() => app.speaker("ws_a")?.hosted?.available);
  });

  test("the player's speakers sit beside Home Assistant's, each set changing alone", async () => {
    const player = await fakePlayer();
    const app = await setup(player.port);
    app.hello("ws_a", ana.id);
    await until(() => app.speaker("ws_a"));
    const kitchen = fakeSpeakerSink("media_player.kitchen", "Kitchen");
    const names = () => app.roster("ws_a").map((device) => device.name);

    app.host.setSinks([kitchen.sink]);
    assert.deepEqual(names().toSorted(), ["Browser ws_a", "Edifier", "Kitchen"]);
    app.host.setSinks([]);
    assert.deepEqual(names().toSorted(), ["Browser ws_a", "Edifier"]);
  });
});
