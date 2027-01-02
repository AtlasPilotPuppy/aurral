import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { parseSongQuery } from "../../backend/services/songSearch/songQuery.ts";
import { recordingQuery } from "../../backend/services/songSearch/musicbrainzRecordings.ts";
import { readVideoTitle } from "../../backend/services/songSearch/youtubeSongs.ts";
import { pairRecordingsWithVideos } from "../../backend/services/songSearch/pairVideos.ts";
import { visibleTracks } from "../../backend/services/songSearch/visibleTracks.ts";
import type { TrackSearchResult } from "../../backend/services/unifiedSearchService.ts";

const song = (over: Partial<TrackSearchResult> & { key: string }): TrackSearchResult => ({
  type: "track",
  source: "metadata",
  id: over.key,
  title: "Song",
  artistName: "Artist",
  albumTitle: null,
  albumMbid: null,
  libraryAlbumId: null,
  streamPath: null,
  inLibrary: false,
  ...over,
});

test("a query is split into terms, and the version word moves to a hint", () => {
  const query = parseSongQuery("While my guitar gently weeps LIVE Prince");
  assert.deepEqual(query?.terms, ["while", "my", "guitar", "gently", "weeps", "prince"]);
  assert.equal(query?.live, true);
  assert.equal(parseSongQuery("Hurt")?.live, undefined);
  assert.equal(parseSongQuery("live"), null);
  assert.equal(parseSongQuery("हनुमान चालीसा")?.terms.length, 2);
  assert.equal(parseSongQuery("a b c d e f g h i j k l")?.terms.length, 8);
});

test("the recording query asks title and artist with the same words and needs a live recording when asked", () => {
  const plain = parseSongQuery("crazy little thing called love robert plant");
  assert.equal(
    recordingQuery(plain!),
    "recording:(crazy little thing called love robert plant) AND artist:(crazy little thing called love robert plant)",
  );
  const live = parseSongQuery("crazy little thing called love live robert plant");
  assert.match(recordingQuery(live!), /AND \(disambiguation:live OR recording:live\)$/);
});

test("video titles give an artist and a title, whatever shape the uploader used", () => {
  const words = ["crazy", "little", "thing", "called", "love", "robert", "plant"];
  assert.deepEqual(
    readVideoTitle(
      "Queen & Robert Plant - Crazy Little Thing Called Love (Freddie Mercury Tribute Concert)",
      "Queen Official",
      words,
    ),
    {
      artist: "Queen & Robert Plant",
      title: "Crazy Little Thing Called Love (Freddie Mercury Tribute Concert)",
    },
  );
  assert.deepEqual(
    readVideoTitle(
      '2021 Remaster "While My Guitar Gently Weeps" Prince, Tom Petty & More | Rock Hall 2004 Induction',
      "Rock & Roll Hall of Fame",
      ["while", "my", "guitar", "gently", "weeps", "prince"],
    ),
    { artist: "Prince, Tom Petty", title: "While My Guitar Gently Weeps" },
  );
  assert.deepEqual(
    readVideoTitle("While My Guitar Gently Weeps - Prince", "Someone", [
      "while",
      "my",
      "guitar",
      "gently",
      "weeps",
      "prince",
    ]),
    { artist: "Prince", title: "While My Guitar Gently Weeps" },
  );
  assert.deepEqual(readVideoTitle("Jeff Buckley Live - Hallelujah", "Fan", ["hallelujah"]), {
    artist: "Jeff Buckley",
    title: "Hallelujah (live)",
  });
  assert.deepEqual(readVideoTitle("Hurt", "Johnny Cash - Topic", ["hurt", "johnny", "cash"]), {
    artist: "Johnny Cash",
    title: "Hurt",
  });
});

test("a recording takes the id of the upload of the same length, title and artist, and each upload is used once", () => {
  const recording = (key: string, durationMs: number | null, artistName = "Tom Petty, Prince") =>
    song({
      key,
      source: "musicbrainz",
      title: "While My Guitar Gently Weeps (live)",
      artistName,
      durationMs,
    });
  const upload = (key: string, sourceVideoId: string, durationMs: number, title?: string) =>
    song({
      key,
      source: "youtube",
      sourceVideoId,
      durationMs,
      title: title ?? "While My Guitar Gently Weeps",
      artistName: "Prince, Tom Petty",
    });
  const rows = pairRecordingsWithVideos([
    recording("rec-380", 380000),
    recording("rec-374", 373640),
    recording("rec-none", null),
    recording("rec-other-artist", 380000, "Somebody Else"),
    upload("up-382", "dWRCooFKk3c", 382000),
    upload("up-far", "farFARfarFA", 500000),
    upload("up-wrong-title", "wrongTITLE1", 380000, "Something Else Entirely"),
  ]);
  assert.deepEqual(
    rows.map((row) => [row.key, row.sourceVideoId ?? null]),
    [
      ["rec-380", "dWRCooFKk3c"],
      ["rec-374", null],
      ["rec-none", null],
      ["rec-other-artist", null],
      ["up-far", "farFARfarFA"],
      ["up-wrong-title", "wrongTITLE1"],
    ],
  );
});

test("a recording with no length takes the first upload that names every credited artist and says it is live, and its length", () => {
  const recording = (
    key: string,
    artistName: string,
    title = "Crazy Little Thing Called Love (live)",
  ) => song({ key, source: "musicbrainz", title, artistName, durationMs: null });
  const upload = (
    key: string,
    sourceVideoId: string,
    artistName: string,
    title: string,
    durationMs = 300000,
  ) => song({ key, source: "youtube", sourceVideoId, artistName, title, durationMs });
  const uploads = [
    upload(
      "up-liveaid",
      "LIVEAID0001",
      "Queen",
      "Crazy Little Thing Called Love (Live Aid 1985)",
      232000,
    ),
    upload(
      "up-tribute",
      "VgCKs9qxO1Q",
      "Queen & Robert Plant",
      "Crazy Little Thing Called Love (Freddie Mercury Tribute Concert)",
      356000,
    ),
    upload(
      "up-studio",
      "STUDIO00001",
      "Queen & Robert Plant",
      "Crazy Little Thing Called Love (Official Video)",
    ),
    upload(
      "up-second",
      "SECOND00001",
      "Queen & Robert Plant",
      "Crazy Little Thing Called Love (Tribute Concert 1992)",
      360000,
    ),
  ];
  const rows = pairRecordingsWithVideos([recording("rec", "Robert Plant and Queen"), ...uploads]);
  assert.deepEqual(
    rows.map((row) => [row.key, row.sourceVideoId ?? null, row.durationMs ?? null]),
    [
      ["rec", "VgCKs9qxO1Q", 356000],
      ["up-liveaid", "LIVEAID0001", 232000],
      ["up-studio", "STUDIO00001", 300000],
      ["up-second", "SECOND00001", 360000],
    ],
  );
  const alone = pairRecordingsWithVideos([
    recording("rec", "Robert Plant and Queen"),
    uploads[0]!,
    uploads[2]!,
  ]);
  assert.deepEqual(
    alone.map((row) => [row.key, row.sourceVideoId ?? null]),
    [
      ["rec", null],
      ["up-liveaid", "LIVEAID0001"],
      ["up-studio", "STUDIO00001"],
    ],
  );
  const lengthKnown = pairRecordingsWithVideos([
    { ...recording("rec-len", "Robert Plant and Queen"), durationMs: 357000 },
    uploads[1]!,
    uploads[3]!,
  ]);
  assert.deepEqual(
    lengthKnown.map((row) => [row.key, row.sourceVideoId ?? null]),
    [
      ["rec-len", "VgCKs9qxO1Q"],
      ["up-second", "SECOND00001"],
    ],
  );
});

test("each extra service keeps its first rows in a bucket the catalogue would fill", () => {
  const catalogue = Array.from({ length: 8 }, (_, index) => song({ key: `c${index}` }));
  const extras = [
    song({ key: "t1", source: "tidal" }),
    song({ key: "t2", source: "tidal" }),
    song({ key: "t3", source: "tidal" }),
    song({ key: "y1", source: "youtube" }),
    song({ key: "m1", source: "musicbrainz" }),
  ];
  const shown = (limit: number) =>
    visibleTracks([...catalogue, ...extras], limit).map((track) => track.key);
  assert.deepEqual(shown(5), ["c0", "c1", "c2", "t1", "t2"]);
  assert.deepEqual(shown(8), ["c0", "c1", "c2", "c3", "t1", "t2", "y1", "m1"]);
  assert.deepEqual(
    shown(20),
    [...catalogue, ...extras].map((track) => track.key),
  );
  assert.deepEqual(
    visibleTracks(catalogue, 5).map((track) => track.key),
    ["c0", "c1", "c2", "c3", "c4"],
  );
});
