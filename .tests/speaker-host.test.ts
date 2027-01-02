import assert from "node:assert/strict";
import { afterAll, afterEach, describe, test, vi } from "vite-plus/test";
import {
  CONNECT_COMMAND_RATE_MAX,
  PLAYER_CONNECT_CHANNEL,
  PLAYER_CONNECT_VERSION,
  type ConnectCommand,
  type ConnectCommandOutcome,
  type ConnectPlayerState,
  type ConnectTrack,
  type PlayerConnectChannelPayload,
} from "../lib/playerConnect.ts";
import { planTrackCommand, planTransfer } from "../frontend/src/utils/connectChunking.ts";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";
import { useFakeClock } from "./helpers/fakeClock.ts";
import { fakeSpeakerSink } from "./helpers/fakeSpeakerSink.ts";
import { testWebSocketClient } from "./helpers/userFixtures.ts";

const [
  state,
  { createPlayerConnectRegistry },
  { SpeakerHost },
  { websocketService },
  { saveSpeakerSettings },
  signing,
  { userOps },
] = await setupIsolatedBackend(
  "speaker-host",
  () => import("../backend/services/playerConnectService.ts"),
  () => import("../backend/services/speakers/speakerHost.ts"),
  () => import("../backend/services/websocketService.ts"),
  () => import("../backend/services/speakers/speakerSettings.ts"),
  () => import("../backend/services/speakers/signedUrl.ts"),
  () => import("../backend/db/helpers/index.ts"),
);

afterAll(() => cleanupIsolatedState(state));
useFakeClock();
const hosts: { close(): void }[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.close();
});

type Delivered = { clientId: string; payload: PlayerConnectChannelPayload };

const track = (id: string, overrides: Partial<ConnectTrack> = {}): ConnectTrack => ({
  entryId: `browser-${id}`,
  id,
  title: `Song ${id}`,
  artist: "Artist",
  album: "Album",
  src: `/library/stream/album-1/${id}`,
  artwork: "/library/albums/7/cover",
  durationMs: 200_000,
  recordHistory: true,
  ...overrides,
});
const pathOf = (id: string) => `/api/library/stream/album-1/${id}`;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(sampleMs?: number) {
  const sent: Delivered[] = [];
  const recorded = { playing: [] as [number, string][], played: [] as [number, string][] };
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
    media: {
      url: (path, userId) => `http://aurral.lan:3001${path}?uid=${userId}`,
      unavailableReason: () => null,
    },
    recorder: {
      nowPlaying: (userId, item) => recorded.playing.push([userId, item.id]),
      played: (userId, item) => recorded.played.push([userId, item.id]),
    },
    sampleMs,
  });
  holder.host = host;
  hosts.push(host);
  const kitchen = fakeSpeakerSink("kitchen", "Kitchen");
  host.setSinks([kitchen.sink]);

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
  let requests = 0;
  const run = async (clientId: string, userId: number, command: ConnectCommand) => {
    requests += 1;
    const requestId = `r${requests}`;
    deliver(clientId, userId, {
      type: "player_command",
      requestId,
      targetClientId: "speaker:kitchen",
      command,
    });
    await flush();
    const result = sent
      .filter(
        (entry) =>
          entry.clientId === clientId &&
          entry.payload.type === "player_command_result" &&
          entry.payload.requestId === requestId,
      )
      .at(-1)?.payload;
    assert.equal(result?.type, "player_command_result");
    return result as ConnectCommandOutcome & { fromClientId: string };
  };
  const states = (clientId: string) =>
    sent.flatMap((entry): ConnectPlayerState[] =>
      entry.clientId === clientId && entry.payload.type === "player_state"
        ? [entry.payload.state]
        : [],
    );
  const roster = (clientId: string) =>
    sent
      .filter((entry) => entry.clientId === clientId && entry.payload.type === "player_roster")
      .map((entry) => (entry.payload.type === "player_roster" ? entry.payload.devices : []))
      .at(-1);
  const attach = (clientId: string, userId: number) =>
    deliver(clientId, userId, { type: "player_attach", targetClientId: "speaker:kitchen" });
  const playing = (id: string, extra: Record<string, unknown> = {}) =>
    kitchen.set({
      status: "playing",
      mediaPath: pathOf(id),
      position: 0,
      positionAt: Date.now(),
      duration: 200,
      ...extra,
    });
  return {
    sent,
    recorded,
    registry,
    host,
    kitchen,
    hello,
    deliver,
    run,
    states,
    roster,
    attach,
    playing,
  };
}

describe("hosted speakers", () => {
  test("a speaker is in every user's roster beside their own devices, and leaves it when removed", () => {
    const { hello, roster, host } = setup();
    hello("ws_a", 10);
    hello("ws_b", 20);

    for (const clientId of ["ws_a", "ws_b"]) {
      const devices = roster(clientId) ?? [];
      assert.deepEqual(
        devices.map((device) => device.name),
        [`Browser ${clientId}`, "Kitchen"],
      );
      const speaker = devices.find((device) => device.clientId === "speaker:kitchen");
      assert.equal(speaker?.kind, "web");
      assert.equal(speaker?.hosted?.available, true);
      assert.ok(speaker?.hosted?.unsupported.includes("remove_entry"));
      assert.ok(!speaker?.hosted?.unsupported.includes("play_queue"));
    }

    host.setSinks([]);
    assert.deepEqual(
      roster("ws_b")?.map((device) => device.name),
      ["Browser ws_b"],
    );
  });

  test("with no speakers configured the host passes everything through", () => {
    const { host, sent, hello, kitchen } = setup();
    host.setSinks([]);
    assert.equal(kitchen.listenerCount(), 0);
    hello("ws_a", 10);
    const roster: PlayerConnectChannelPayload = {
      type: "player_roster",
      selfClientId: "ws_a",
      devices: [],
    };
    assert.equal(host.decorate(roster), roster);
    assert.equal(
      host.handleMessage("ws_a", 10, { type: "player_attach", targetClientId: null }),
      false,
    );
    assert.equal(
      host.handleMessage("ws_a", 10, {
        type: "player_command",
        requestId: "r1",
        targetClientId: "speaker:kitchen",
        command: { type: "play" },
      }),
      false,
    );
    assert.equal(
      sent.some((entry) => entry.payload.type === "player_command_result"),
      false,
    );
  });

  test("attaching sends the speaker's state; attaching elsewhere or detaching stops it", () => {
    const { hello, attach, states, kitchen, deliver, playing } = setup();
    hello("ws_a", 10);
    hello("ws_phone", 10);

    assert.equal(attach("ws_a", 10), true);
    const first = states("ws_a");
    assert.equal(first.length, 1);
    assert.equal(first[0]?.queueIncluded, true);
    assert.equal(first[0]?.outputLabel, "Kitchen");

    kitchen.set({ volume: 0.8 });
    assert.equal(states("ws_a").at(-1)?.volume, 0.8);
    assert.equal(states("ws_a").at(-1)?.queueIncluded, false);

    deliver("ws_a", 10, { type: "player_attach", targetClientId: "ws_phone" });
    const before = states("ws_a").length;
    playing("x");
    assert.equal(states("ws_a").length, before);

    attach("ws_a", 10);
    deliver("ws_a", 10, { type: "player_attach", targetClientId: null });
    const after = states("ws_a").length;
    kitchen.set({ volume: 0.2 });
    assert.equal(states("ws_a").length, after);
  });

  test("a client that has left the Connect channel stops receiving speaker state", () => {
    const { hello, attach, states, kitchen, registry } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);
    registry.handleDisconnect("ws_a");
    const before = states("ws_a").length;
    kitchen.set({ volume: 0.9 });
    assert.equal(states("ws_a").length, before);
  });

  test("play_queue hands signed media to the speaker, answers at once, and follows the speaker's track", async () => {
    const { hello, run, attach, states, kitchen, playing, sent } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);

    const result = await run("ws_a", 10, {
      type: "play_queue",
      tracks: [track("a"), track("b"), track("c")],
      startTrackId: "b",
      source: { type: "album", id: 7 },
    });
    assert.equal(result.ok, true);
    assert.equal(result.fromClientId, "speaker:kitchen");

    const [load] = kitchen.loads();
    assert.equal(load?.mode, "replace");
    assert.deepEqual(
      load?.items.map((item) => item.mediaPath),
      [pathOf("b"), pathOf("c")],
    );
    assert.ok(load?.items.every((item) => item.url.includes("uid=10")));
    assert.equal(
      load?.items[0]?.artwork,
      "http://aurral.lan:3001/api/library/albums/7/cover?uid=10",
    );

    const starting = states("ws_a").at(-1);
    assert.equal(starting?.isStarting, true);
    assert.deepEqual(
      starting?.queue?.map((item) => item.id),
      ["a", "b", "c"],
    );

    playing("b");
    const now = states("ws_a").at(-1);
    assert.equal(now?.isStarting, false);
    assert.equal(now?.isPlaying, true);
    assert.equal(now?.currentTrack?.id, "b");
    assert.equal(now?.currentIndex, 1);
    assert.equal(now?.queueIncluded, false);

    playing("c");
    assert.equal(states("ws_a").at(-1)?.currentTrack?.id, "c");
    assert.equal(
      JSON.stringify(sent).includes("aurral.lan"),
      false,
      "signed URLs never reach a controller",
    );
  });

  test("tracks that cannot play on speakers are skipped, and a queue of only those is refused", async () => {
    const { hello, run, kitchen } = setup();
    hello("ws_a", 10);
    const mixed = await run("ws_a", 10, {
      type: "play_queue",
      tracks: [
        track("a"),
        track("p", { src: "/api/deezer/preview?id=1", isPreview: true }),
        track("q", { src: "https://example.test/audio.mp3" }),
      ],
    });
    assert.equal(mixed.ok, true);
    assert.deepEqual(mixed.result, { skipped: 2 });
    assert.equal(kitchen.loads().at(-1)?.items.length, 1);

    const none = await run("ws_a", 10, {
      type: "play_queue",
      tracks: [track("q", { src: "https://example.test/audio.mp3" })],
    });
    assert.equal(none.ok, false);
    assert.match(none.error ?? "", /can play on speakers/);
  });

  test("queue next and add keep the queue in order; an idle speaker just plays", async () => {
    const { hello, run, kitchen, playing, attach, states } = setup();
    hello("ws_a", 10);
    hello("ws_b", 20);
    attach("ws_a", 10);

    await run("ws_b", 20, { type: "add_to_queue", tracks: [track("a"), track("b")] });
    assert.equal(kitchen.loads().at(-1)?.mode, "replace");
    playing("a");

    await run("ws_a", 10, { type: "add_to_queue", tracks: [track("e")] });
    await run("ws_a", 10, { type: "queue_next", tracks: [track("n")] });
    assert.deepEqual(
      kitchen.loads().map((load) => load.mode),
      ["replace", "add", "next"],
    );
    assert.deepEqual(
      states("ws_a")
        .at(-1)
        ?.queue?.map((item) => item.id),
      ["a", "n", "b", "e"],
    );
  });

  test("tracks added while a start is in flight join the queue; once the start deadline passes the speaker is idle again", async () => {
    const { hello, run, kitchen, attach, states } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);

    await run("ws_a", 10, { type: "play_queue", tracks: [track("a"), track("b")] });
    await run("ws_a", 10, { type: "add_to_queue", tracks: [track("c")] });
    await run("ws_a", 10, { type: "queue_next", tracks: [track("n")] });
    assert.deepEqual(
      kitchen.loads().map((load) => load.mode),
      ["replace", "add", "next"],
    );
    assert.deepEqual(
      states("ws_a")
        .at(-1)
        ?.queue?.map((item) => item.id),
      ["a", "n", "b", "c"],
    );

    await vi.advanceTimersByTimeAsync(20_100);
    await run("ws_a", 10, { type: "add_to_queue", tracks: [track("d")] });
    assert.equal(kitchen.loads().at(-1)?.mode, "replace");
    assert.deepEqual(
      states("ws_a")
        .at(-1)
        ?.queue?.map((item) => item.id),
      ["d"],
    );
  });

  test("a playlist too big for one Connect message arrives whole and in order, as a play or a move", async () => {
    const playlist = Array.from({ length: 300 }, (_, index) =>
      track(`t${index}`, {
        title: `A Reasonably Long Track Title Number ${index}`,
        album: "Album Title Goes Here (Deluxe Edition)",
        artistMbid: "c0b2500e-0cef-4130-869d-732b23ed9df5",
        albumMbid: "9e3d5d57-4b1c-4a39-8d59-0c1d2f1b8a11",
        queueSource: { type: "playlist", id: "pl_1", label: "Road trip", href: "/playlists/pl_1" },
      }),
    );
    const ids = playlist.map((item) => item.id);
    const queueIds = (all: ConnectPlayerState[]) => all.at(-1)?.queue?.map((item) => item.id);

    const played = setup();
    played.hello("ws_a", 10);
    played.attach("ws_a", 10);
    const plan = planTrackCommand(
      { type: "play_queue", tracks: playlist, startTrackId: "t0" },
      { idle: false },
    );
    assert.ok(plan && plan.length > 1);
    for (const command of plan) assert.equal((await played.run("ws_a", 10, command)).ok, true);
    assert.deepEqual(queueIds(played.states("ws_a")), ids);
    assert.deepEqual(
      played.kitchen.loads().map((load) => load.mode),
      ["replace", ...plan.slice(1).map(() => "add")],
    );
    assert.equal(
      played.kitchen.loads().reduce((total, load) => total + load.items.length, 0),
      300,
    );

    const moved = setup();
    moved.hello("ws_a", 10);
    moved.attach("ws_a", 10);
    const move = planTransfer({
      queue: playlist,
      playbackOrder: playlist.map((_, index) => index),
      currentIndex: 0,
      position: 0,
      isShuffleEnabled: false,
      repeatMode: "off",
      source: null,
      autoplay: true,
    });
    assert.ok(move && move.rest.length > 0);
    assert.equal(
      (await moved.run("ws_a", 10, { type: "transfer_in", snapshot: move.first })).ok,
      true,
    );
    for (const tracks of move.rest) {
      assert.equal((await moved.run("ws_a", 10, { type: "add_to_queue", tracks })).ok, true);
    }
    assert.deepEqual(queueIds(moved.states("ws_a")), ids);
    assert.equal(moved.kitchen.loads()[0]?.mode, "replace");
    assert.ok(
      moved.kitchen
        .loads()
        .slice(1)
        .every((load) => load.mode === "add"),
    );
  });

  test("skip_to restarts the speaker from that track; a stale revision is refused", async () => {
    const { hello, run, kitchen, playing, states, attach } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);
    await run("ws_a", 10, { type: "play_queue", tracks: [track("a"), track("b"), track("c")] });
    playing("a");
    const revision = states("ws_a").at(-1)?.revision;

    const stale = await run("ws_a", 10, {
      type: "skip_to",
      playbackIndex: 2,
      revision: (revision ?? 0) + 5,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.revision, revision);

    const skipped = await run("ws_a", 10, { type: "skip_to", playbackIndex: 2, revision });
    assert.equal(skipped.ok, true);
    assert.deepEqual(
      kitchen
        .loads()
        .at(-1)
        ?.items.map((item) => item.mediaPath),
      [pathOf("c")],
    );

    const missing = await run("ws_a", 10, { type: "skip_to", playbackIndex: 9 });
    assert.equal(missing.ok, false);
  });

  test("previous restarts a track that has played a while, and goes back near its start", async () => {
    const { hello, run, kitchen, playing } = setup();
    hello("ws_a", 10);
    await run("ws_a", 10, { type: "play_queue", tracks: [track("a"), track("b")] });
    playing("b", { position: 1 });
    await run("ws_a", 10, { type: "previous" });
    assert.deepEqual(
      kitchen
        .loads()
        .at(-1)
        ?.items.map((item) => item.mediaPath),
      [pathOf("a"), pathOf("b")],
    );

    playing("b", { position: 40, positionAt: Date.now() });
    await run("ws_a", 10, { type: "previous" });
    assert.deepEqual(kitchen.controls().at(-1), { type: "seek", seconds: 0 });
  });

  test("music started elsewhere is named, and back goes to the previous song", async () => {
    const { deliver, hello, run, states, kitchen } = setup();
    hello("ws_a", 10);
    deliver("ws_a", 10, { type: "player_attach", targetClientId: "speaker:kitchen" });
    const media = { title: "Elsewhere", artist: "Someone", album: "Record" };
    kitchen.set({ status: "playing", media, position: 40, positionAt: Date.now() });
    assert.deepEqual(states("ws_a").at(-1)?.external, media);
    assert.equal(states("ws_a").at(-1)?.currentTrack, null);

    await run("ws_a", 10, { type: "previous" });
    assert.deepEqual(kitchen.controls().at(-1), { type: "previous" });

    // The other song is not passed off as the one Aurral is starting.
    await run("ws_a", 10, { type: "play_queue", tracks: [track("a")] });
    assert.equal(states("ws_a").at(-1)?.external, undefined);
    kitchen.set({ mediaPath: pathOf("a"), media: { ...media, title: "Song a" } });
    assert.equal(states("ws_a").at(-1)?.currentTrack?.id, "a");
    assert.equal(states("ws_a").at(-1)?.external, undefined);

    kitchen.set({ status: "idle", mediaPath: null, media });
    assert.equal(states("ws_a").at(-1)?.external, undefined);
  });

  test("transport, mute and repeat go to the speaker; unsupported commands say so", async () => {
    const { hello, run, kitchen, playing } = setup();
    hello("ws_a", 10);
    playing("a");

    await run("ws_a", 10, { type: "toggle_play_pause" });
    kitchen.set({ status: "paused" });
    await run("ws_a", 10, { type: "toggle_play_pause" });
    await run("ws_a", 10, { type: "next" });
    await run("ws_a", 10, { type: "seek", position: 61 });
    await run("ws_a", 10, { type: "toggle_mute" });
    await run("ws_a", 10, { type: "toggle_repeat" });
    assert.deepEqual(kitchen.controls(), [
      { type: "pause" },
      { type: "play" },
      { type: "next" },
      { type: "seek", seconds: 61 },
      { type: "mute", muted: true },
      { type: "repeat", mode: "all" },
    ]);

    for (const command of [
      { type: "remove_entry", entryId: "x" },
      { type: "clear_queue" },
      { type: "toggle_shuffle" },
      { type: "start_radio", seed: {}, label: "Radio" },
    ] satisfies ConnectCommand[]) {
      const outcome = await run("ws_a", 10, command);
      assert.equal(outcome.ok, false, command.type);
      assert.match(outcome.error ?? "", /don't support/);
    }
  });

  test("an unavailable speaker refuses commands, shows it, and recovers", async () => {
    const { hello, attach, run, kitchen, states, roster } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);
    kitchen.set({ available: false });
    assert.equal(states("ws_a").at(-1)?.playbackError, "Kitchen is unavailable");
    assert.equal(
      roster("ws_a")?.find((d) => d.clientId === "speaker:kitchen")?.hosted?.available,
      false,
    );

    const refused = await run("ws_a", 10, { type: "play" });
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /unavailable/);

    kitchen.set({ available: true });
    assert.equal(states("ws_a").at(-1)?.playbackError, null);
    assert.equal(
      roster("ws_a")?.find((d) => d.clientId === "speaker:kitchen")?.hosted?.available,
      true,
    );
  });

  test("a speaker that rejects a load shows the error and stops looking busy", async () => {
    const { hello, attach, run, kitchen, states } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);
    kitchen.failLoads("Player not found");
    const result = await run("ws_a", 10, { type: "play_queue", tracks: [track("a")] });
    assert.equal(result.ok, true);
    await flush();
    const last = states("ws_a").at(-1);
    assert.equal(last?.isStarting, false);
    assert.match(last?.playbackError ?? "", /Kitchen: Player not found/);
  });

  test("a speaker that never starts reports it once the start deadline passes", async () => {
    const { hello, attach, run, states } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);
    await run("ws_a", 10, { type: "play_queue", tracks: [track("a")] });
    assert.equal(states("ws_a").at(-1)?.isStarting, true);
    await vi.advanceTimersByTimeAsync(20_100);
    const last = states("ws_a").at(-1);
    assert.equal(last?.isStarting, false);
    assert.equal(last?.playbackError, "Kitchen did not start playing");
  });

  test("commands past the rate limit are refused", async () => {
    const { hello, run } = setup();
    hello("ws_a", 10);
    let refused = 0;
    for (let i = 0; i < CONNECT_COMMAND_RATE_MAX + 5; i += 1) {
      const outcome = await run("ws_a", 10, { type: "play" });
      if (!outcome.ok && outcome.error === "Too many playback commands") refused += 1;
    }
    assert.equal(refused, 5);
  });

  test("volume changes made while one is in flight collapse to the latest", async () => {
    const { hello, run, kitchen } = setup();
    hello("ws_a", 10);
    kitchen.holdControls(true);
    for (const volume of [0.1, 0.2, 0.3, 0.4]) {
      assert.equal((await run("ws_a", 10, { type: "set_volume", volume })).ok, true);
    }
    assert.deepEqual(kitchen.controls(), [{ type: "volume", level: 0.1 }]);
    kitchen.holdControls(false);
    await flush();
    await flush();
    assert.deepEqual(kitchen.controls(), [
      { type: "volume", level: 0.1 },
      { type: "volume", level: 0.4 },
    ]);
  });

  test("moving playback in plays the rest of the queue from the same moment, and out pauses the speaker", async () => {
    const { hello, run, kitchen, playing, attach } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);
    const queue = [track("a"), track("b"), track("c")];

    const moved = await run("ws_a", 10, {
      type: "transfer_in",
      snapshot: {
        queue,
        playbackOrder: [2, 0, 1],
        currentIndex: 1,
        position: 83,
        isShuffleEnabled: true,
        repeatMode: "off",
        source: null,
        autoplay: false,
      },
    });
    assert.equal(moved.ok, true);
    assert.deepEqual(
      kitchen
        .loads()
        .at(-1)
        ?.items.map((item) => item.mediaPath),
      [pathOf("a"), pathOf("b")],
    );

    playing("a");
    await flush();
    assert.deepEqual(kitchen.controls(), [{ type: "seek", seconds: 83 }, { type: "pause" }]);

    kitchen.set({
      status: "playing",
      mediaPath: pathOf("b"),
      position: 12,
      positionAt: Date.now(),
    });
    const controlsBefore = kitchen.controls().length;
    const taken = await run("ws_a", 10, { type: "export_snapshot" });
    assert.equal(taken.ok, true);
    assert.deepEqual(
      taken.snapshot?.queue.map((item) => item.id),
      ["a", "b"],
    );
    assert.equal(taken.snapshot?.currentIndex, 1);
    assert.equal(taken.snapshot?.position, 12);
    assert.equal(taken.snapshot?.autoplay, true);
    assert.deepEqual(kitchen.controls().slice(controlsBefore), [{ type: "pause" }]);

    kitchen.set({ status: "idle", mediaPath: null });
    const empty = await run("ws_a", 10, { type: "export_snapshot" });
    assert.equal(empty.ok, false);
  });

  test("removing a speaker detaches whoever was controlling it", () => {
    const { hello, attach, sent, host } = setup();
    hello("ws_a", 10);
    attach("ws_a", 10);
    host.setSinks([]);
    const detached = sent.find((entry) => entry.payload.type === "player_detached");
    assert.equal(detached?.clientId, "ws_a");
    assert.equal(
      detached?.payload.type === "player_detached" && detached.payload.targetClientId,
      "speaker:kitchen",
    );
  });
});

describe("recording what speakers play", () => {
  test("a track counts as played for the person who queued it once half of it has been heard", async () => {
    const { hello, run, playing, recorded } = setup();
    hello("ws_a", 10);
    hello("ws_b", 20);
    await run("ws_a", 10, { type: "play_queue", tracks: [track("a")] });
    playing("a");
    await run("ws_b", 20, { type: "add_to_queue", tracks: [track("b")] });
    assert.deepEqual(recorded.playing, [[10, "a"]]);
    await vi.advanceTimersByTimeAsync(60_000);
    assert.deepEqual(recorded.played, []);
    await vi.advanceTimersByTimeAsync(45_000);
    assert.deepEqual(recorded.played, [[10, "a"]]);
    await vi.advanceTimersByTimeAsync(30_000);
    assert.deepEqual(recorded.played, [[10, "a"]]);

    playing("b");
    assert.deepEqual(recorded.playing.at(-1), [20, "b"]);
    await vi.advanceTimersByTimeAsync(105_000);
    assert.deepEqual(recorded.played, [
      [10, "a"],
      [20, "b"],
    ]);
  });

  test("skipping around does not count as listening, and pausing does not either", async () => {
    const { hello, run, playing, kitchen, recorded } = setup();
    hello("ws_a", 10);
    await run("ws_a", 10, { type: "play_queue", tracks: [track("a")] });
    playing("a");
    await vi.advanceTimersByTimeAsync(10_000);
    kitchen.set({ position: 50, positionAt: Date.now() });
    await vi.advanceTimersByTimeAsync(10_000);
    assert.deepEqual(recorded.played, []);

    kitchen.set({ status: "paused", position: 60, positionAt: Date.now() });
    await vi.advanceTimersByTimeAsync(600_000);
    assert.deepEqual(recorded.played, []);

    kitchen.set({ status: "playing", position: 60, positionAt: Date.now() });
    await vi.advanceTimersByTimeAsync(80_000);
    assert.deepEqual(recorded.played, []);
    await vi.advanceTimersByTimeAsync(10_000);
    assert.deepEqual(recorded.played, [[10, "a"]]);
  });

  test("tracks that opt out of history are not recorded, and nothing runs while paused", async () => {
    const { hello, run, playing, kitchen, recorded } = setup();
    hello("ws_a", 10);
    await run("ws_a", 10, {
      type: "play_queue",
      tracks: [track("a", { recordHistory: false })],
    });
    playing("a");
    await vi.advanceTimersByTimeAsync(150_000);
    assert.deepEqual(recorded, { playing: [], played: [] });

    kitchen.set({ status: "paused" });
    const timers = vi.getTimerCount();
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(vi.getTimerCount(), timers);
  });
});

describe("through the real websocket service", () => {
  test("hello, attach and play_queue reach the speaker with a URL the server will accept", async () => {
    saveSpeakerSettings({ externalBaseUrl: "http://aurral.lan:3001/" });
    const kitchen = fakeSpeakerSink("wired", "Wired");
    websocketService.speakers.setSinks([kitchen.sink]);
    const person = userOps.createUser("speaker-wired", "password-hash");
    assert.ok(person);
    const received: Record<string, unknown>[] = [];
    const client = testWebSocketClient(person.id, [PLAYER_CONNECT_CHANNEL], (raw) =>
      received.push(JSON.parse(String(raw))),
    );
    Object.assign(client.ws, { bufferedAmount: 0 });
    websocketService.clients.add(client);
    websocketService.clientsById.set(client.id, client);
    const message = (body: unknown) =>
      websocketService.handleMessage(client, Buffer.from(JSON.stringify(body)));

    message({
      type: "player_hello",
      version: PLAYER_CONNECT_VERSION,
      writerId: "w",
      name: "Test",
      kind: "web",
      canSetVolume: true,
      outputLabel: null,
    });
    const rosters = received.filter((entry) => entry.type === "player_roster");
    const devices = rosters.at(-1)?.devices as { clientId: string; hosted?: unknown }[];
    assert.deepEqual(
      devices.map((device) => device.clientId),
      [client.id, "speaker:wired"],
    );

    message({ type: "player_attach", targetClientId: "speaker:wired" });
    assert.equal(received.at(-1)?.fromClientId, "speaker:wired");

    message({
      type: "player_command",
      requestId: "r1",
      targetClientId: "speaker:wired",
      command: { type: "play_queue", tracks: [track("a")] },
    });
    await flush();
    const result = received.find((entry) => entry.type === "player_command_result");
    assert.equal(result?.ok, true);

    const item = kitchen.loads()[0]?.items[0];
    assert.ok(item?.url.startsWith("http://aurral.lan:3001/api/library/stream/album-1/a?"));
    const url = new URL(item?.url ?? "");
    assert.equal(
      signing.resolveSignedMediaUser(url.pathname, Object.fromEntries(url.searchParams))?.id,
      person.id,
    );

    websocketService.clients.delete(client);
    websocketService.clientsById.delete(client.id);
    websocketService.playerConnect.handleDisconnect(client.id);
    websocketService.speakers.setSinks([]);
  });
});
