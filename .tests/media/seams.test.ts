// One check per place where upstream code calls into the media feature. A rebase can merge
// cleanly and still drop a hook; these fail when it does.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { afterAll, beforeAll, test } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";
import type { AppEnv } from "../../backend/middleware/requestUser.ts";

const [state, { db }, { userOps }, { createSession }, guards] = await setupIsolatedBackend(
  "media-seams",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/config/session-helpers.ts"),
  () => import("../../backend/middleware/guards.ts"),
);

beforeAll(() => resetDatabase(db));
afterAll(() => cleanupIsolatedState(state));

test("a link token plays a station, and does not open the station list", async () => {
  const user = userOps.createUser("seam", "hash", "user");
  assert.ok(user);
  const { token } = createSession(user.id);
  const app = new Hono<AppEnv>()
    .use(async (c, next) => {
      c.set("clientIp", "203.0.113.9");
      c.set("peerIp", "203.0.113.9");
      c.set("protocol", "http");
      await next();
    })
    .use(guards.authenticate)
    .all("*", (c) => c.text(c.get("user")?.username ?? "nobody"));
  const who = async (path: string, method = "GET") => {
    const response = await app.request(path, { method });
    return response.status === 200 ? response.text() : response.status;
  };
  assert.equal(await who(`/api/media/stream/station/1?token=${token}`), "seam");
  assert.notEqual(await who(`/api/media/stations?token=${token}`), "seam");
});

test("upstream files still call into the media feature", async () => {
  const hooks = {
    "backend/config/db-sqlite.ts": ["ensureMediaTables(db)"],
    "frontend/src/components/GlobalPlayerBar.tsx": [
      "usePlayerFavorite(asLibraryCandidate(currentTrack))",
      "if (isLiveStation(currentTrack)) {",
    ],
    "backend/routes/api.ts": ['.route("/", media)'],
    "backend/routes/subsonic.ts": ["subsonicStations(user.id)"],
    "frontend/src/App.tsx": ['path="/library/stations"'],
    "frontend/src/navigation/useSectionNav.ts": ["...MEDIA_LIBRARY_VIEWS"],
    "frontend/src/contexts/AudioQueueProvider.tsx": [
      "if (isLiveStation(currentTrack)) return null;",
      "if (isLiveStation(track)) {",
      "reconnectStationRef.current(track.entryId)",
    ],
  };
  for (const [file, expected] of Object.entries(hooks)) {
    const source = await readFile(new URL(`../../${file}`, import.meta.url), "utf8");
    for (const hook of expected) assert.ok(source.includes(hook), `${file} lost: ${hook}`);
  }
});
