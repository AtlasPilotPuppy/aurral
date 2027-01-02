import assert from "node:assert/strict";
import net from "node:net";
import { afterAll, afterEach, beforeEach, describe, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "./helpers/backendTestHarness.ts";
import { useFakeClock } from "./helpers/fakeClock.ts";
import { startFakeHomeAssistant } from "./helpers/fakeHomeAssistant.ts";
import type { SpeakerMedia } from "../backend/services/speakers/speakerTypes.ts";

const [
  state,
  { HaLink },
  { HaSink, snapshotOf },
  runtime,
  { saveSpeakerSettings },
  { websocketService },
] = await setupIsolatedBackend(
  "speaker-home-assistant",
  () => import("../backend/services/speakers/haLink.ts"),
  () => import("../backend/services/speakers/haSink.ts"),
  () => import("../backend/services/speakers/speakerRuntime.ts"),
  () => import("../backend/services/speakers/speakerSettings.ts"),
  () => import("../backend/services/websocketService.ts"),
);

afterAll(() => cleanupIsolatedState(state));
useFakeClock();

const KITCHEN = "media_player.kitchen";
const STUDY = "media_player.study";
const NOT_CHOSEN = "media_player.garage";

let ha: Awaited<ReturnType<typeof startFakeHomeAssistant>>;
const links: InstanceType<typeof HaLink>[] = [];

beforeEach(async () => {
  ha = await startFakeHomeAssistant();
  ha.setEntity(KITCHEN, "paused", {
    friendly_name: "Kitchen",
    volume_level: 0.4,
    mass_player_type: "player",
  });
  ha.setEntity(STUDY, "idle", { friendly_name: "Study", mass_player_type: "player" });
  ha.setEntity(NOT_CHOSEN, "playing", { friendly_name: "Garage" });
});

afterEach(async () => {
  for (const link of links.splice(0)) link.stop();
  runtime.stopSpeakers();
  await ha.stop();
});

function open(entities = [KITCHEN, STUDY], token = "good-token") {
  const link = new HaLink({ url: ha.url, token, entities });
  links.push(link);
  return link;
}

const whenStatus = (link: InstanceType<typeof HaLink>, done: () => boolean) =>
  new Promise<void>((resolve) => {
    if (done()) return resolve();
    const off = link.onStatus(() => {
      if (!done()) return;
      off();
      resolve();
    });
  });

const whenEntity = (link: InstanceType<typeof HaLink>, entityId: string, done: () => boolean) =>
  new Promise<void>((resolve) => {
    if (done()) return resolve();
    const off = link.watch(entityId, () => {
      if (!done()) return;
      off();
      resolve();
    });
  });

const connected = async (link: InstanceType<typeof HaLink>) => {
  link.start();
  await whenStatus(link, () => link.connected);
  await whenEntity(link, KITCHEN, () => link.get(KITCHEN) !== undefined);
};

const media = (id: string): SpeakerMedia => ({
  url: `http://aurral.lan:3001/api/library/stream/a/${id}?uid=1&exp=2&sig=3`,
  mediaPath: `/api/library/stream/a/${id}`,
  title: id,
  artist: "Artist",
  album: "Album",
  artwork: null,
  durationMs: null,
});

describe("Home Assistant entities", () => {
  test("a media_player state becomes what the speaker host needs", () => {
    const at = Date.UTC(2026, 11, 9, 12, 0, 0);
    const playing = snapshotOf(
      {
        entityId: KITCHEN,
        state: "playing",
        updatedAt: at + 5000,
        attributes: {
          media_content_id:
            "http://aurral.lan:3001/api/library/stream/album-1/track-9?uid=1&exp=2&sig=abc",
          media_position: 41.5,
          media_position_updated_at: new Date(at).toISOString(),
          media_duration: 215,
          volume_level: 0.35,
          is_volume_muted: true,
          repeat: "all",
        },
      },
      true,
    );
    assert.deepEqual(playing, {
      available: true,
      status: "playing",
      mediaPath: "/api/library/stream/album-1/track-9",
      position: 41.5,
      positionAt: at,
      duration: 215,
      volume: 0.35,
      muted: true,
      repeat: "all",
    });

    const bare = snapshotOf(
      {
        entityId: KITCHEN,
        state: "idle",
        updatedAt: at,
        attributes: { media_content_id: "library://track/1" },
      },
      true,
    );
    assert.equal(bare.mediaPath, null);
    assert.equal(bare.volume, null);
    assert.equal(bare.repeat, null);
    assert.equal(bare.status, "idle");

    for (const down of ["unavailable", "unknown"]) {
      assert.equal(
        snapshotOf({ entityId: KITCHEN, state: down, updatedAt: at, attributes: {} }, true)
          .available,
        false,
      );
    }
    assert.equal(snapshotOf(undefined, true).available, false);
    assert.equal(
      snapshotOf({ entityId: KITCHEN, state: "playing", updatedAt: at, attributes: {} }, false)
        .available,
      false,
    );
  });

  test("a Music Assistant player reports our link wrapped as builtin://track/<url>", () => {
    const at = Date.UTC(2026, 11, 12, 17, 0, 0);
    const wrapped = snapshotOf(
      {
        entityId: KITCHEN,
        state: "playing",
        updatedAt: at,
        attributes: {
          media_content_id:
            "builtin://track/http://192.168.1.20:3001/api/library/stream/4142/5216?uid=1&exp=2&sig=abc",
        },
      },
      true,
    );
    assert.equal(wrapped.mediaPath, "/api/library/stream/4142/5216");

    const foreign = snapshotOf(
      {
        entityId: KITCHEN,
        state: "playing",
        updatedAt: at,
        attributes: { media_content_id: "builtin://track/http://other.lan/music/song.flac" },
      },
      true,
    );
    assert.equal(foreign.mediaPath, null);
    assert.equal(foreign.media, undefined);

    const named = snapshotOf(
      {
        entityId: KITCHEN,
        state: "paused",
        updatedAt: at,
        attributes: {
          media_content_id: "library://track/9",
          media_title: "Elsewhere",
          media_artist: "Someone",
          media_album_name: "Record",
        },
      },
      true,
    );
    assert.deepEqual(named.media, { title: "Elsewhere", artist: "Someone", album: "Record" });
  });

  test("the link asks Home Assistant only for the chosen speakers and follows their changes", async () => {
    const link = open([KITCHEN, STUDY]);
    await connected(link);
    assert.equal(link.get(KITCHEN)?.attributes.friendly_name, "Kitchen");
    assert.equal(link.get(NOT_CHOSEN), undefined);

    ha.setEntity(KITCHEN, "playing", {
      friendly_name: "Kitchen",
      volume_level: 0.4,
      mass_player_type: "player",
      media_position: 12,
    });
    await whenEntity(link, KITCHEN, () => link.get(KITCHEN)?.state === "playing");
    assert.equal(link.get(KITCHEN)?.attributes.media_position, 12);
    assert.equal(link.get(KITCHEN)?.attributes.volume_level, 0.4);

    ha.setEntity(KITCHEN, "playing", { friendly_name: "Kitchen", mass_player_type: "player" });
    await whenEntity(
      link,
      KITCHEN,
      () => !("volume_level" in (link.get(KITCHEN)?.attributes ?? {})),
    );
    assert.equal(link.get(KITCHEN)?.attributes.media_position, undefined);

    ha.setEntity(NOT_CHOSEN, "paused");
    ha.removeEntity(STUDY);
    await whenEntity(link, STUDY, () => link.get(STUDY) === undefined);
    assert.equal(link.get(NOT_CHOSEN), undefined);
  });

  test("a sink turns speaker commands into the right Home Assistant calls", async () => {
    const link = open();
    await connected(link);
    const sink = new HaSink(link, KITCHEN);
    assert.equal(sink.name, "Kitchen");

    await sink.load([media("a"), media("b")], "next");
    await sink.control({ type: "pause" });
    await sink.control({ type: "play" });
    await sink.control({ type: "next" });
    await sink.control({ type: "previous" });
    await sink.control({ type: "seek", seconds: 61 });
    await sink.control({ type: "volume", level: 0.7 });
    await sink.control({ type: "mute", muted: true });
    await sink.control({ type: "repeat", mode: "one" });

    assert.deepEqual(ha.calls, [
      {
        domain: "music_assistant",
        service: "play_media",
        entityId: KITCHEN,
        data: { media_id: [media("a").url, media("b").url], enqueue: "next" },
      },
      { domain: "media_player", service: "media_pause", entityId: KITCHEN, data: {} },
      { domain: "media_player", service: "media_play", entityId: KITCHEN, data: {} },
      { domain: "media_player", service: "media_next_track", entityId: KITCHEN, data: {} },
      { domain: "media_player", service: "media_previous_track", entityId: KITCHEN, data: {} },
      {
        domain: "media_player",
        service: "media_seek",
        entityId: KITCHEN,
        data: { seek_position: 61 },
      },
      {
        domain: "media_player",
        service: "volume_set",
        entityId: KITCHEN,
        data: { volume_level: 0.7 },
      },
      {
        domain: "media_player",
        service: "volume_mute",
        entityId: KITCHEN,
        data: { is_volume_muted: true },
      },
      { domain: "media_player", service: "repeat_set", entityId: KITCHEN, data: { repeat: "one" } },
    ]);

    ha.failServiceCalls("Player kitchen is not available");
    await assert.rejects(sink.control({ type: "play" }), /Player kitchen is not available/);
  });

  test("loads reach Home Assistant one at a time, in the order they were sent", async () => {
    const link = open();
    await connected(link);
    const sink = new HaSink(link, KITCHEN);

    ha.holdServiceCalls(true);
    const first = sink.load([media("a")], "replace");
    const second = sink.load([media("b")], "add");
    await ha.whenCalls(1);
    ha.releaseServiceCall();
    await first;
    await ha.whenCalls(2);
    ha.holdServiceCalls(false);
    await second;

    assert.equal(ha.maxInFlight(), 1);
    assert.deepEqual(
      ha.calls.map((call) => call.data.enqueue),
      ["replace", "add"],
    );

    ha.failServiceCalls("Player kitchen is not available");
    await assert.rejects(sink.load([media("c")], "replace"), /not available/);
    ha.failServiceCalls(null);
    await sink.load([media("d")], "add");
    assert.deepEqual(ha.calls.at(-1)?.data.media_id, [media("d").url]);
  });

  test("a refused token is reported once and never retried", async () => {
    const link = open([KITCHEN], "wrong-token");
    link.start();
    await whenStatus(link, () => link.status.state === "error");
    assert.match(link.status.error ?? "", /Invalid access token/);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    assert.equal(ha.connections(), 1);
  });

  test("a dropped connection marks speakers unavailable, then reconnects and catches up", async () => {
    const link = open();
    await connected(link);
    const sink = new HaSink(link, KITCHEN);
    const changes: boolean[] = [];
    sink.subscribe(() => changes.push(sink.snapshot().available));
    assert.equal(sink.snapshot().available, true);

    ha.dropConnections();
    await whenStatus(link, () => link.status.state === "error");
    assert.equal(sink.snapshot().available, false);
    assert.equal(changes.at(-1), false);

    ha.setEntity(KITCHEN, "playing", { friendly_name: "Kitchen", volume_level: 0.9 });
    await vi.advanceTimersByTimeAsync(1000);
    await whenStatus(link, () => link.connected);
    await whenEntity(link, KITCHEN, () => link.get(KITCHEN)?.state === "playing");
    assert.equal(sink.snapshot().available, true);
    assert.equal(sink.snapshot().volume, 0.9);
    assert.equal(ha.connections(), 2);
  });

  test("an unreachable Home Assistant is retried with a growing delay that stops at a minute", async () => {
    await ha.stop();
    const link = open();
    const attemptTimes: number[] = [];
    link.onStatus(() => {
      if (link.status.state === "connecting") attemptTimes.push(Date.now());
    });
    link.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    link.stop();

    const gaps = attemptTimes.slice(1).map((time, index) => time - (attemptTimes[index] ?? 0));
    const expected = [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000];
    assert.ok(gaps.length >= expected.length, `${gaps.length} retries`);
    for (const [index, delay] of expected.entries()) {
      const gap = gaps[index] ?? 0;
      assert.ok(
        gap >= delay && gap < delay + 500,
        `retry ${index + 1} waited ${gap}ms, not ${delay}`,
      );
    }
    ha = await startFakeHomeAssistant();
  });

  test("a silent Home Assistant is dropped by the heartbeat and reconnected", async () => {
    const link = open();
    await connected(link);
    ha.ignorePings();
    await vi.advanceTimersByTimeAsync(41_000);
    await whenStatus(link, () => link.status.state === "error" || link.connected);
    await vi.advanceTimersByTimeAsync(1000);
    await whenStatus(link, () => link.connected);
    assert.equal(ha.connections() >= 2, true);
  });

  test("stopping the link closes the socket and does not reconnect", async () => {
    const link = open();
    await connected(link);
    link.stop();
    assert.equal(link.status.state, "off");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    assert.equal(ha.connections(), 1);
    assert.equal(link.get(KITCHEN), undefined);

    link.start();
    await whenStatus(link, () => link.connected);
    assert.equal(ha.connections(), 2);
  });
});

describe("the speakers feature switch", () => {
  const connect = vi.spyOn(net.Socket.prototype, "connect");

  test("off by default: no socket is opened and no speaker is hosted", async () => {
    connect.mockClear();
    await runtime.syncSpeakers();
    assert.equal(connect.mock.calls.length, 0);
    assert.deepEqual(websocketService.speakers.roster(), []);
    assert.deepEqual(runtime.getSpeakerStatus(), { state: "off", error: null });
  });

  test("enabled without a complete setup says what is missing and still opens nothing", async () => {
    saveSpeakerSettings({ enabled: true, haUrl: ha.url, entities: [] });
    connect.mockClear();
    await runtime.syncSpeakers();
    assert.equal(connect.mock.calls.length, 0);
    assert.equal(runtime.getSpeakerStatus().state, "error");
    assert.match(runtime.getSpeakerStatus().error ?? "", /at least one speaker/);
  });

  test("turning it on hosts the chosen speakers; turning it off removes them and closes the link", async () => {
    saveSpeakerSettings({
      enabled: true,
      haUrl: ha.url,
      token: "good-token",
      entities: [KITCHEN, STUDY],
    });
    await runtime.syncSpeakers();
    const names = () => websocketService.speakers.roster().map((device) => device.clientId);
    assert.deepEqual(names(), [`speaker:${KITCHEN}`, `speaker:${STUDY}`]);
    await ha.whenClients(1);

    saveSpeakerSettings({ enabled: false });
    await runtime.syncSpeakers();
    assert.deepEqual(names(), []);
    assert.deepEqual(runtime.getSpeakerStatus(), { state: "off", error: null });
    await ha.whenClients(0);
  });

  test("the player list puts Music Assistant speakers first and explains a refused token", async () => {
    const players = await runtime.listHomeAssistantPlayers(ha.url, "good-token");
    assert.deepEqual(
      players.map((player) => [player.entityId, player.musicAssistant]),
      [
        [KITCHEN, true],
        [STUDY, true],
        [NOT_CHOSEN, false],
      ],
    );
    await assert.rejects(runtime.listHomeAssistantPlayers(ha.url, "nope"), /Invalid access token/);
  });
});

describe("player discovery", () => {
  test("players that cannot play media (a Tesla remote) are not offered", () => {
    const players = runtime.playersFromStates([
      { entity_id: "media_player.car", state: "off", attributes: { supported_features: 16437 } },
      {
        entity_id: "media_player.box",
        state: "idle",
        attributes: { supported_features: 16437 | 512 },
      },
      { entity_id: "media_player.legacy", state: "idle", attributes: {} },
    ]);
    assert.deepEqual(players.map((p: { entityId: string }) => p.entityId).sort(), [
      "media_player.box",
      "media_player.legacy",
    ]);
  });
});
