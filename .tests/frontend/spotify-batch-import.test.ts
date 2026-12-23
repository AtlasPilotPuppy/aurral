import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  describeSelection,
  runSpotifyBatchImport,
  summarizeBatch,
  type BatchPlaylist,
  type BatchProgress,
} from "../../frontend/src/pages/playlists/import/spotifyBatchImport.ts";

const playlist = (id: string, name: string): BatchPlaylist => ({ id, name });
const apiFailure = (status: number, data: { message?: string; code?: string }) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, statusText: "", headers: new Headers(), data },
  });

test("a batch imports one playlist at a time, in order, under names that stay unique", async () => {
  const reserved = new Set(["gym"]);
  const calls: string[] = [];
  const progress: BatchProgress[] = [];
  let active = 0;
  let overlapped = false;
  const result = await runSpotifyBatchImport({
    playlists: [playlist("a", "Road trip"), playlist("b", "Road trip"), playlist("c", "Gym")],
    reservedNames: reserved,
    onProgress: (step) => progress.push(step),
    importOne: async ({ id }, name) => {
      overlapped ||= active > 0;
      active += 1;
      await Promise.resolve();
      calls.push(`${id}:${name}`);
      active -= 1;
      return { alreadyAdded: false };
    },
  });

  assert.deepEqual(calls, ["a:Road trip", "b:Road trip 2", "c:Gym 2"]);
  assert.equal(overlapped, false);
  assert.deepEqual(progress, [
    { index: 1, total: 3, name: "Road trip" },
    { index: 2, total: 3, name: "Road trip" },
    { index: 3, total: 3, name: "Gym" },
  ]);
  assert.deepEqual([...reserved], ["gym"]);
  assert.equal(result.stopped, null);
  assert.deepEqual(result.remaining, []);
  assert.deepEqual(summarizeBatch(result), { failed: false, message: "Imported 3 of 3" });
});

test("a playlist that fails or was already imported is reported without stopping the batch or keeping its name", async () => {
  const result = await runSpotifyBatchImport({
    playlists: [
      playlist("a", "Mix"),
      playlist("b", "Mix"),
      playlist("c", "Mix"),
      playlist("d", "Mix"),
      playlist("e", "Mix"),
    ],
    reservedNames: new Set(),
    importOne: async ({ id }) => {
      if (id === "b")
        throw apiFailure(502, {
          code: "SPOTIFY_INCOMPLETE_PLAYLIST",
          message: "Spotify returned 1 of 1001 playlist items",
        });
      return { alreadyAdded: id === "d" };
    },
  });

  assert.deepEqual(
    result.outcomes.map((outcome) => [outcome.playlist.id, outcome.status]),
    [
      ["a", "imported"],
      ["b", "failed"],
      ["c", "imported"],
      ["d", "already-imported"],
      ["e", "imported"],
    ],
  );
  assert.deepEqual(
    result.outcomes.flatMap((outcome) => (outcome.status === "imported" ? [outcome.name] : [])),
    ["Mix", "Mix 2", "Mix 3"],
  );
  const failure = result.outcomes.find((outcome) => outcome.status === "failed");
  assert.equal(
    failure?.status === "failed" && failure.message,
    "Spotify returned 1 of 1001 playlist items",
  );
  assert.equal(result.stopped, null);
  assert.deepEqual(summarizeBatch(result), {
    failed: true,
    message: "Imported 3 of 5, 1 already imported, 1 failed",
  });
});

test("Spotify asking to reconnect, a rate limit, or leaving the page stops the batch and keeps what was not imported", async () => {
  const stops = [
    { error: apiFailure(401, { code: "SPOTIFY_AUTH_REQUIRED" }), stopped: "auth" },
    { error: apiFailure(429, { message: "Too many requests" }), stopped: "rate-limit" },
  ];
  for (const { error, stopped } of stops) {
    const called: string[] = [];
    const result = await runSpotifyBatchImport({
      playlists: [playlist("a", "A"), playlist("b", "B"), playlist("c", "C")],
      reservedNames: new Set(),
      importOne: async ({ id }) => {
        called.push(id);
        if (id === "b") throw error;
        return { alreadyAdded: false };
      },
    });
    assert.deepEqual(called, ["a", "b"]);
    assert.equal(result.stopped, stopped);
    assert.deepEqual(result.remaining, [playlist("b", "B"), playlist("c", "C")]);
    assert.deepEqual(summarizeBatch(result), {
      failed: true,
      message: "Imported 1 of 3, 2 not started",
    });
  }

  const leaving = new AbortController();
  const result = await runSpotifyBatchImport({
    playlists: [playlist("a", "A"), playlist("b", "B")],
    reservedNames: new Set(),
    signal: leaving.signal,
    importOne: async () => {
      leaving.abort();
      return { alreadyAdded: false };
    },
  });
  assert.equal(result.stopped, "cancelled");
  assert.deepEqual(result.remaining, [playlist("b", "B")]);
});

test("the selection summary counts playlists and their tracks", () => {
  assert.equal(
    describeSelection([{ trackCount: 1200 }, { trackCount: 240 }, { trackCount: null }]),
    `3 playlists, about ${(1440).toLocaleString()} tracks`,
  );
  assert.equal(describeSelection([{ trackCount: 1 }]), "1 playlist, about 1 track");
});
