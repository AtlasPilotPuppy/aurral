import assert from "node:assert/strict";
import * as v from "valibot";
import { test } from "vite-plus/test";
import WebSocket from "ws";
import { PLAYER_CONNECT_CHANNEL, PLAYER_CONNECT_VERSION } from "../../lib/playerConnect.ts";
import { AurralApi } from "../aurral.ts";
import { HA_SPEAKERS } from "../services/homeassistant.ts";
import { local } from "../services/service.ts";
import { LISTENER, LOGIN } from "../state.ts";
import { aurralRows, getJson, has, ports, until } from "./eden.ts";

const KITCHEN = `speaker:${HA_SPEAKERS[0]}`;

const device = v.looseObject({
  clientId: v.string(),
  name: v.string(),
  hosted: v.optional(v.looseObject({ available: v.boolean() })),
  trackTitle: v.nullable(v.optional(v.string())),
});
const roster = v.looseObject({ type: v.literal("player_roster"), devices: v.array(device) });
const haState = v.object({
  calls: v.array(v.object({ domain: v.string(), service: v.string(), data: v.looseObject({}) })),
  fetches: v.array(v.object({ path: v.string(), status: v.number() })),
});
const libraryTracks = v.looseObject({
  items: v.array(
    v.looseObject({
      id: v.number(),
      title: v.string(),
      artistName: v.string(),
      albums: v.array(v.looseObject({ albumId: v.number() })),
    }),
  ),
});

// A browser's Connect session: it keeps the last roster and every message it was sent.
async function connect(user: { username: string; password: string }, name: string) {
  const api = new AurralApi(ports);
  await api.login(user);
  const socket = new WebSocket(
    `${local(ports.aurralApi).replace("http", "ws")}/ws?token=${encodeURIComponent(api.token ?? "")}`,
  );
  const received: unknown[] = [];
  socket.on("message", (raw) => received.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.send(JSON.stringify({ type: "subscribe", channels: [PLAYER_CONNECT_CHANNEL] }));
  socket.send(
    JSON.stringify({
      type: "player_hello",
      version: PLAYER_CONNECT_VERSION,
      writerId: `eden-${name}`,
      name,
      kind: "web",
      canSetVolume: true,
      outputLabel: null,
    }),
  );
  const lastRoster = () => {
    for (const message of received.toReversed()) {
      const parsed = v.safeParse(roster, message);
      if (parsed.success) return parsed.output.devices;
    }
    return [];
  };
  return {
    api,
    socket,
    received,
    kitchen: () => lastRoster().find((entry) => entry.clientId === KITCHEN),
    send: (message: unknown) => socket.send(JSON.stringify(message)),
    close: () => socket.close(),
  };
}

const haUrl = () => `${local(ports.hass)}/__eden/state`;
const readHa = async () => v.parse(haState, await getJson(haUrl()));

async function libraryTrackSources(api: AurralApi) {
  const page = v.parse(
    libraryTracks,
    await api.get("/library?kind=tracks&page=1&pageSize=3&sort=name&availableOnly=true"),
  );
  return page.items.flatMap((item) => {
    const album = item.albums[0];
    if (!album) return [];
    return {
      entryId: `eden-${item.id}`,
      id: String(item.id),
      title: item.title,
      artist: item.artistName,
      album: "Eden",
      src: `/library/stream/${album.albumId}/${item.id}`,
      artwork: null,
      durationMs: 200_000,
      recordHistory: true,
      libraryTrackId: String(item.id),
    };
  });
}

const speakersStatus = async (api: AurralApi) =>
  v.parse(
    v.looseObject({ enabled: v.boolean(), status: v.looseObject({ state: v.string() }) }),
    await api.get("/speakers"),
  );

test.skipIf(!has("hass"))(
  "speakers in Home Assistant play a Library track for whoever queued it",
  async () => {
    const admin = await connect(LOGIN, "admin browser");
    const listener = await connect(LISTENER, "listener phone");
    try {
      // Everyone on the server sees the same speakers, not only the admin.
      for (const session of [admin, listener]) {
        await until("the Kitchen speaker in the Devices menu", async () => session.kitchen());
        assert.equal(session.kitchen()?.hosted?.available, true);
      }

      // The listener picks the kitchen and plays a Library track on it.
      const tracks = await libraryTrackSources(listener.api);
      assert.ok(tracks.length >= 2, "the Library has tracks to play");
      listener.send({ type: "player_attach", targetClientId: KITCHEN });
      listener.send({
        type: "player_command",
        requestId: "eden-play",
        targetClientId: KITCHEN,
        command: { type: "play_queue", tracks, startTrackId: tracks[0]?.id },
      });

      // The speaker is given signed links and fetches them from Aurral itself.
      const played = await until("the speaker to fetch the track", async () => {
        const state = await readHa();
        return state.fetches.length > 0 ? state : null;
      });
      assert.equal(played.fetches[0]?.status, 206);
      const play = played.calls.find((call) => call.service === "play_media");
      assert.ok(play, "Aurral asked Music Assistant to play");
      const [signed] = v.parse(v.object({ media_id: v.array(v.string()) }), play.data).media_id;
      assert.ok(signed);
      assert.equal((await fetch(signed, { headers: { range: "bytes=0-9" } })).status, 206);

      // The link works for that track alone and only as signed.
      const unsigned = signed.split("?")[0] ?? "";
      assert.equal((await fetch(unsigned)).status, 401);
      const forged = new URL(signed);
      forged.searchParams.set("sig", "0".repeat(forged.searchParams.get("sig")?.length ?? 1));
      assert.equal((await fetch(forged)).status, 401);
      const swapped = new URL(signed);
      swapped.pathname = swapped.pathname.replace(/[^/]+$/, "0");
      assert.equal((await fetch(swapped)).status, 401);

      // The speaker's own clock plays the track, and the play is the listener's.
      const speakerPlays = (username: string) =>
        aurralRows(
          "SELECT COUNT(*) AS plays FROM play_events WHERE source = 'speaker' AND user_id = (SELECT id FROM users WHERE username = ?)",
          username,
        )[0]?.plays;
      assert.equal(speakerPlays(LOGIN.username), 0);
      await until(
        "the play to be recorded for the person who queued it",
        async () => Number(speakerPlays(LISTENER.username)) > 0,
        90_000,
      );
      assert.equal(speakerPlays(LOGIN.username), 0, "the admin who only watched has no play");
    } finally {
      admin.close();
      listener.close();
    }
  },
  120_000,
);

test.skipIf(!has("hass"))(
  "a Home Assistant outage shows speakers as unavailable and they come back",
  async () => {
    const admin = await connect(LOGIN, "admin browser");
    try {
      await until("the Kitchen speaker", async () => admin.kitchen()?.hosted?.available);
      await getJson(haUrl(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seconds: 6 }),
      });
      await until("the Kitchen to show as unavailable", async () => {
        return admin.kitchen()?.hosted?.available === false;
      });
      assert.equal((await speakersStatus(admin.api)).status.state, "error");

      await until("the Kitchen to come back", async () => admin.kitchen()?.hosted?.available);
      assert.equal((await speakersStatus(admin.api)).status.state, "connected");
    } finally {
      admin.close();
    }
  },
  60_000,
);

test.skipIf(!has("hass"))("turning speakers off removes them from the Devices menu", async () => {
  const admin = await connect(LOGIN, "admin browser");
  try {
    await until("the Kitchen speaker", async () => admin.kitchen());
    await admin.api.put("/speakers", { enabled: false });
    await until("the speakers to leave the Devices menu", async () => !admin.kitchen());

    await admin.api.put("/speakers", { enabled: true });
    await until("the speakers to return", async () => admin.kitchen());
  } finally {
    admin.close();
  }
});
