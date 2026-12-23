import { test, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [
  state,
  { ytdlpSource },
  { getDownloadClient },
  { youtubeSongSearch },
  { buildResolvedJobTrack },
] = await setupIsolatedBackend(
  "ytdlp-known-video",
  () => import("../../backend/services/ytdlpSource.ts"),
  () => import("../../backend/services/download/downloadClientSettings.ts"),
  () => import("../../backend/services/apiClients/youtube.ts"),
  () => import("../../backend/services/downloadUtils.ts"),
);

afterAll(async () => {
  vi.restoreAllMocks();
  await cleanupIsolatedState(state);
});

const ytdlp = getDownloadClient("ytdlp");
const video = {
  id: "abc123DEF45",
  title: "Geet Govind - Mangal Geet",
  url: "https://www.youtube.com/watch?v=abc123DEF45",
  channel: "music addicted",
  durationSec: 289,
  liveStatus: "",
};
const imported = (youtubeId: string | null) => ({
  ...buildResolvedJobTrack({
    artistName: "music addicted",
    trackName: "Geet Govind - Mangal Geet",
    durationMs: 289000,
    youtubeId,
  }),
  upgradeForJobId: null,
});

function spyOnSearches() {
  return {
    songs: vi.spyOn(youtubeSongSearch, "search").mockResolvedValue([]),
    videos: vi.spyOn(ytdlp, "search").mockResolvedValue([]),
  };
}

test("a track imported from a YouTube video is looked up by its id and not searched for", async () => {
  const lookup = vi.spyOn(ytdlp, "lookup").mockResolvedValue(video);
  const searches = spyOnSearches();
  const results = await ytdlpSource.tracks.search(imported("abc123DEF45"), {
    denied: new Set(),
    upgrade: null,
  });
  assert.deepEqual(
    results.map((result) => [result.id, result.artist, result.durationMs]),
    [["abc123DEF45", "music addicted", 289000]],
  );
  assert.equal(lookup.mock.calls.length, 1);
  assert.equal(searches.songs.mock.calls.length + searches.videos.mock.calls.length, 0);
  vi.restoreAllMocks();
});

test("a video that is gone, turned down, or never known sends the search", async () => {
  const gone = vi.spyOn(ytdlp, "lookup").mockRejectedValue(new Error("Video unavailable"));
  const searches = spyOnSearches();
  await ytdlpSource.tracks.search(imported("abc123DEF45"), { denied: new Set(), upgrade: null });
  assert.equal(gone.mock.calls.length, 1);
  assert.ok(searches.songs.mock.calls.length > 0);

  const lookups = vi.spyOn(ytdlp, "lookup").mockResolvedValue(video);
  searches.songs.mockClear();
  lookups.mockClear();
  await ytdlpSource.tracks.search(imported("abc123DEF45"), {
    denied: new Set(["abc123DEF45"]),
    upgrade: null,
  });
  await ytdlpSource.tracks.search(imported(null), { denied: new Set(), upgrade: null });
  assert.equal(lookups.mock.calls.length, 0);
  assert.equal(searches.songs.mock.calls.length, 2);
  vi.restoreAllMocks();
});
