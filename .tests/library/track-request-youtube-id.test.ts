import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { test, beforeAll, beforeEach, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [isolatedState, { db }, { downloadTracker }, { downloadWorker }, { api }] =
  await setupIsolatedBackend(
    "track-request-youtube-id",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
    () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
    () => import("../../backend/routes/api.ts"),
  );

const app = signedInAs(testUser(1, { role: "admin" })).route("/", api);
const originalWorkerStart = downloadWorker.start;
beforeAll(() => {
  downloadWorker.start = async () => {};
});
beforeEach(() => {
  resetDatabase(db);
  downloadTracker.clearAll();
});
afterAll(async () => {
  downloadWorker.start = originalWorkerStart;
  await cleanupIsolatedState(isolatedState);
});

const requestTrack = async (body: Record<string, unknown>) => {
  const response = await app.request("/library/downloads/track", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      artistName: "Rock Hall Band",
      trackName: "While My Guitar Gently Weeps (live)",
      durationMs: 380000,
      ...body,
    }),
  });
  const result: { jobId: string } = await response.json();
  return { status: response.status, jobId: result.jobId };
};

const storedVideo = (jobId: string) =>
  db
    .prepare<unknown[], { source_video_id: string | null }>(
      "SELECT source_video_id FROM download_jobs WHERE id = ?",
    )
    .get(jobId)?.source_video_id;

test("a track requested with a YouTube video id keeps that video on its job", async () => {
  const { status, jobId } = await requestTrack({ sourceVideoId: "dWRCooFKk3c" });

  assert.equal(status, 202);
  assert.equal(storedVideo(jobId), "dWRCooFKk3c");
});

test("something that is not a video id is ignored, and a plain request has none", async () => {
  const bad = await requestTrack({ sourceVideoId: "https://youtu.be/dWRCooFKk3c" });
  const plain = await requestTrack({ trackName: "Another Song" });

  assert.equal(bad.status, 202);
  assert.equal(storedVideo(bad.jobId), null);
  assert.equal(storedVideo(plain.jobId), null);
});
