import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, test } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import { listen, signedInAs } from "../helpers/honoApp.ts";
import { json, stubFetch } from "../helpers/stubFetch.ts";
import { testUser } from "../helpers/userFixtures.ts";

const [
  state,
  { db },
  { userOps },
  { default: media },
  transport,
  { subsonicStations },
  { isSignablePath },
] = await setupIsolatedBackend(
  "media-stations",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/routes/media.ts"),
  () => import("../../backend/services/media/publicStream.ts"),
  () => import("../../backend/services/media/subsonicStations.ts"),
  () => import("../../backend/services/speakers/signedUrl.ts"),
);

// Packed-audio HLS: each segment is an ID3 timestamp tag followed by ADTS frames.
const id3 = Buffer.concat([
  Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 3]),
  Buffer.from("tag"),
]);
const frame = (text: string) => Buffer.concat([Buffer.from([0xff, 0xf1]), Buffer.from(text)]);
const playlist = (sequence: number, segments: string[], extra = "#EXT-X-ENDLIST") =>
  [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:1",
    `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    ...segments.flatMap((segment) => ["#EXTINF:1,", segment]),
    extra,
  ].join("\n");
const MASTER = [
  "#EXTM3U",
  '#EXT-X-STREAM-INF:BANDWIDTH=32000,CODECS="mp4a.40.5"',
  "missing.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.5"',
  "media.m3u8",
].join("\n");
let liveReloads = 0;
let emptyReloads = 0;
const waits: number[] = [];
const HLS: Record<string, () => string | Buffer> = {
  "/hls/master.m3u8": () => MASTER,
  "/hls/media.m3u8": () => playlist(7, ["a.aac", "b.aac"]),
  "/hls/live.m3u8": () =>
    liveReloads++ === 0 ? playlist(1, ["a.aac", "b.aac"], "") : playlist(2, ["b.aac", "c.aac"]),
  "/hls/locked.m3u8": () => playlist(1, ["a.aac"], '#EXT-X-KEY:METHOD=AES-128,URI="k"'),
  "/hls/private.m3u8": () => playlist(1, ["http://private.example/a.aac"]),
  "/hls/ts.m3u8": () => playlist(1, ["one.ts"]),
  "/hls/huge.m3u8": () => playlist(1, ["a.aac"], `#EXT-X-ENDLIST\n#${"x".repeat(600_000)}`),
  "/hls/many.m3u8": () =>
    playlist(
      1,
      Array.from({ length: 6000 }, () => "a.aac"),
    ),
  "/hls/empty.m3u8": () => playlist(++emptyReloads, ["empty.aac"], ""),
  "/hls/empty.aac": () => Buffer.alloc(0),
  "/hls/slow.m3u8": () =>
    playlist(1, ["a.aac"], "").replace("TARGETDURATION:1", "TARGETDURATION:999999999"),
  "/hls/a.aac": () => Buffer.concat([id3, frame("one;")]),
  "/hls/b.aac": () => Buffer.concat([id3, frame("two;")]),
  "/hls/c.aac": () => Buffer.concat([id3, frame("three;")]),
  "/hls/one.ts": () =>
    execFileSync("ffmpeg", [
      ..."-v error -f lavfi -i sine=duration=1 -c:a aac -f mpegts pipe:1".split(" "),
    ]),
};

let station: Server;
let port = 0;
let userId = 0;
let otherId = 0;

beforeAll(async () => {
  resetDatabase(db);
  userId = Number(userOps.createUser("listener", "hash", "user")?.id);
  otherId = Number(userOps.createUser("other", "hash", "user")?.id);
  station = createServer((req, res) => {
    const hls = HLS[req.url ?? ""];
    if (hls) {
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(hls());
    } else if (req.url === "/moved") {
      res.writeHead(302, { location: "http://private.example/secret" }).end();
    } else if (req.url === "/smuggled") {
      res.writeHead(200, { "content-type": "audio/mpeg, text/html" }).end("<script></script>");
    } else if (req.url === "/page") {
      res.writeHead(200, { "content-type": "text/html" }).end("<script></script>");
    } else {
      res.writeHead(200, { "content-type": "Audio/MPEG; charset=x" }).end("live-audio");
    }
  });
  await new Promise<void>((resolve) => station.listen(0, "127.0.0.1", resolve));
  port = (station.address() as AddressInfo).port;
  transport.streamTransport.wait = async (ms: number) => {
    waits.push(ms);
    return undefined;
  };
  transport.streamTransport.resolve = async (url: string) => {
    if (new URL(url).hostname !== "localhost") throw new Error("private address");
    return { url, addresses: [{ address: "127.0.0.1", family: 4 }] };
  };
});

afterAll(async () => {
  station.close();
  await cleanupIsolatedState(state);
});

const appFor = (id: number) => signedInAs(testUser(id)).route("/", media);

const add = async (path: string, name: string, id = userId) => {
  const response = await appFor(id).request("/media/stations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: `http://localhost:${port}${path}`, name }),
  });
  return { status: response.status, body: await response.json() };
};

const favorites = async (id: number) => {
  const response = await appFor(id).request("/media/stations");
  return (await response.json()).favorites as { id: number; name: string; streamPath: string }[];
};

const play = async (stationId: number, method = "GET", as = userId) => {
  const server = await listen(appFor(as));
  try {
    const { port: appPort } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${appPort}/media/stream/station/${stationId}`, {
      method,
    });
    return {
      status: response.status,
      type: response.headers.get("content-type"),
      body: Buffer.from(await response.arrayBuffer()),
    };
  } finally {
    server.close();
  }
};

test("a station added by address is a favorite of that listener only", async () => {
  const added = await add("/live", "Test FM");
  assert.equal(added.status, 201);
  assert.equal(added.body.streamPath, `/media/stream/station/${added.body.id}`);
  assert.deepEqual(
    (await favorites(userId)).map((item) => item.name),
    ["Test FM"],
  );
  assert.deepEqual(await favorites(otherId), []);

  await appFor(userId).request(`/media/stations/${added.body.id}/favorite`, { method: "DELETE" });
  assert.deepEqual(await favorites(userId), []);
});

test("an address that is not http is refused", async () => {
  const response = await appFor(userId).request("/media/stations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "file:///etc/passwd", name: "x" }),
  });
  assert.equal(response.status, 400);
});

test("search offers only stations with an address and gives each a stream path", async (t) => {
  stubFetch(t, (url) => {
    assert.equal(url.searchParams.get("name"), "jazz");
    return json([
      { stationuuid: "a", name: " Jazz One ", url_resolved: "http://jazz.example/1", hls: 0 },
      { stationuuid: "b", name: "Jazz HLS", url_resolved: "http://jazz.example/2", hls: 1 },
      { stationuuid: "c", name: "No address", url_resolved: "", hls: 0 },
    ]);
  });
  const response = await appFor(userId).request("/media/stations/search?q=jazz");
  const { stations } = await response.json();
  assert.deepEqual(
    stations.map((item: { name: string }) => item.name),
    ["Jazz One", "Jazz HLS"],
  );
  assert.equal(stations[0].name, "Jazz One");
  assert.equal(stations[0].favorite, false);
  assert.match(stations[0].streamPath, /^\/media\/stream\/station\/\d+$/);
});

test("the stream is relayed from the station", async () => {
  const { body } = await add("/live", "Test FM");
  const played = await play(body.id);
  assert.deepEqual(
    [played.status, played.type, played.body.toString()],
    [200, "audio/mpeg", "live-audio"],
  );
  assert.equal((await play(body.id, "HEAD")).status, 200);
});

test("a redirect to a private address and a page that is not audio are refused", async () => {
  const moved = await add("/moved", "Moved");
  assert.equal((await play(moved.body.id)).status, 502);
  const page = await add("/page", "Page");
  const played = await play(page.body.id);
  assert.equal(played.status, 502);
  assert.doesNotMatch(played.body.toString(), /script/);
});

test("a content type that also names a web page is refused", async () => {
  const { body } = await add("/smuggled", "Smuggled");
  const played = await play(body.id);
  assert.equal(played.status, 502);
  assert.doesNotMatch(played.body.toString(), /script/);
});

test("a station one listener added is closed to every other listener", async () => {
  const mine = await add("/private?key=secret", "Mine");
  const favorite = await appFor(otherId).request(`/media/stations/${mine.body.id}/favorite`, {
    method: "PUT",
  });
  assert.equal(favorite.status, 404);
  assert.equal((await play(mine.body.id, "GET", otherId)).status, 404);

  const theirs = await add("/private?key=secret", "Renamed", otherId);
  assert.notEqual(theirs.body.id, mine.body.id);
  assert.equal((await favorites(userId)).find((item) => item.id === mine.body.id)?.name, "Mine");
});

test("Subsonic apps and speakers can use a favorite station", async () => {
  const { body } = await add("/live", "Phone FM", otherId);
  const offered = subsonicStations(otherId).filter((item) => item.id === `station:${body.id}`);
  assert.deepEqual(offered, [
    {
      id: `station:${body.id}`,
      name: "Phone FM",
      streamUrl: `http://localhost:${port}/live`,
    },
  ]);
  assert.equal(isSignablePath(`/api${body.streamPath}`), true);
});

const aacText = (body: Buffer) => body.toString("latin1").replaceAll("\u00ff\u00f1", "");

test("an HLS station plays as one continuous audio stream", async () => {
  const { body } = await add("/hls/master.m3u8", "Delhi");
  const played = await play(body.id);
  assert.equal(played.status, 200);
  assert.equal(played.type, "audio/aac");
  assert.equal(aacText(played.body), "one;two;");
});

test("a live HLS playlist is followed without repeating segments", async () => {
  const { body } = await add("/hls/live.m3u8", "Live");
  assert.equal(aacText((await play(body.id)).body), "one;two;three;");
});

test("HLS segments that are video transport streams are turned into audio", async () => {
  const { body } = await add("/hls/ts.m3u8", "Chennai");
  const played = await play(body.id);
  assert.equal(played.type, "audio/aac");
  assert.equal(played.body[0], 0xff);
  assert.ok(played.body.length > 1000);
});

test("an encrypted playlist and a private segment address are refused", async () => {
  for (const path of ["/hls/locked.m3u8", "/hls/private.m3u8"]) {
    const { body } = await add(path, path);
    assert.equal((await play(body.id)).status, 502, path);
  }
});

test("an oversized playlist is refused", async () => {
  for (const path of ["/hls/huge.m3u8", "/hls/many.m3u8"]) {
    const { body } = await add(path, path);
    assert.equal((await play(body.id)).status, 502, path);
  }
});

test("a station cannot set how often it is asked again, nor keep a silent stream open", async () => {
  waits.length = 0;
  const slow = await add("/hls/slow.m3u8", "Slow");
  await play(slow.body.id);
  assert.ok(waits.length > 0 && waits.every((ms) => ms <= 15_000), String(waits[0]));

  const empty = await add("/hls/empty.m3u8", "Empty");
  assert.equal((await play(empty.body.id)).status, 502);
  assert.ok(emptyReloads < 20, String(emptyReloads));
});
