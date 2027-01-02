import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterAll, beforeAll, test } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "./helpers/backendTestHarness.ts";
import type { AppEnv } from "../backend/middleware/requestUser.ts";

const [state, { db }, { dbOps, userOps }, guards, signing] = await setupIsolatedBackend(
  "speaker-signed-url",
  () => import("../backend/config/db-sqlite.ts"),
  () => import("../backend/db/helpers/index.ts"),
  () => import("../backend/middleware/guards.ts"),
  () => import("../backend/services/speakers/signedUrl.ts"),
);

beforeAll(() => resetDatabase(db));
afterAll(() => cleanupIsolatedState(state));

const STREAM = "/api/library/stream/album-1/track-9";
const NOW = Date.UTC(2026, 11, 9, 12);

const app = () =>
  new Hono<AppEnv>()
    .use(guards.authenticate, guards.requireAuth)
    .get("/api/library/stream/:album/:track", (c) => c.text(String(c.var.user.id)))
    .get("/api/library/artists", (c) => c.text(String(c.var.user.id)))
    .get("/api/library/albums/:id/cover", (c) => c.text(String(c.var.user.id)));

test("a signed speaker URL plays one library track for the person who queued it, and nothing else", async () => {
  dbOps.updateSettings({ onboardingComplete: true });
  const created = userOps.createUser("speaker-signed", "password-hash");
  assert.ok(created);
  const signed = signing.signMediaPath(STREAM, created.id);
  assert.ok(signed);

  const played = await app().request(signed);
  assert.equal(played.status, 200);
  assert.equal(await played.text(), String(created.id));

  const head = await app().request(signed, { method: "HEAD" });
  assert.equal(head.status, 200);

  assert.equal((await app().request(STREAM)).status, 401);

  const other = signing.signMediaPath("/api/library/stream/album-1/track-10", created.id);
  assert.ok(other);
  const crossed = `/api/library/stream/album-1/track-10?${signed.split("?")[1]}`;
  assert.equal((await app().request(crossed)).status, 401);
  assert.equal((await app().request(other)).status, 200);

  const asArtists = `/api/library/artists?${signed.split("?")[1]}`;
  assert.equal((await app().request(asArtists)).status, 401);
});

test("a signed URL is refused when tampered with, expired, for another user, or for a deleted user", async () => {
  const created = userOps.createUser("speaker-signed-2", "password-hash");
  assert.ok(created);
  const signed = signing.signMediaPath(STREAM, created.id, NOW);
  assert.ok(signed);
  const query = new URLSearchParams(signed.split("?")[1]);
  const at = (overrides: Record<string, string>) => {
    const next = new URLSearchParams(query);
    for (const [key, value] of Object.entries(overrides)) next.set(key, value);
    return Object.fromEntries(next);
  };

  assert.ok(signing.resolveSignedMediaUser(STREAM, at({}), NOW + 1000));
  assert.equal(
    signing.resolveSignedMediaUser(STREAM, at({}), NOW + signing.SIGNED_MEDIA_TTL_MS),
    null,
  );
  assert.equal(
    signing.resolveSignedMediaUser(STREAM, at({ uid: String(created.id + 1) }), NOW),
    null,
  );
  assert.equal(
    signing.resolveSignedMediaUser(STREAM, at({ sig: `${query.get("sig")}x` }), NOW),
    null,
  );
  assert.equal(
    signing.resolveSignedMediaUser(STREAM, at({ exp: String(Number(query.get("exp")) + 60) }), NOW),
    null,
  );

  userOps.deleteUser(created.id);
  assert.equal(signing.resolveSignedMediaUser(STREAM, at({}), NOW + 1000), null);
});

test("only library and playlist audio and cover paths can be signed", () => {
  for (const path of [
    "/api/library/albums/12/cover",
    "/api/library/artwork/album/abc",
    "/api/playlists/stream/job-1",
    "/api/playlists/track-artwork/job-1?playlistId=p1&v=current",
    "/api/playlists/artwork/p1?v=3",
    "/api/previews?artistName=A&trackName=B",
    "/api/deezer/preview?artist=A&track=B",
  ]) {
    assert.ok(signing.signMediaPath(path, 1), path);
  }
  for (const path of [
    "/api/library/artists",
    "/api/library/file-stream/a/b",
    "/api/playlists/staging-stream/job-1",
    "/api/playlists/artwork/p1/preview",
    "/api/deezer/preview-other",
    "/api/auth/me",
    "/api/library/stream/a/b/../../../auth/me",
    "/rest/stream",
  ]) {
    assert.equal(signing.signMediaPath(path, 1), null, path);
  }
});

test("a signed preview link plays the one song it names", async () => {
  const created = userOps.createUser("speaker-preview", "password-hash");
  assert.ok(created);
  const previews = new Hono<AppEnv>()
    .use(guards.authenticate, guards.requireAuth)
    .get("/api/previews", guards.requireStreamAuth, (c) => c.text(String(c.var.user.id)))
    .get("/api/deezer/preview", guards.requireStreamAuth, (c) => c.text(String(c.var.user.id)));

  for (const path of [
    "/api/previews?artistName=A&trackName=B",
    "/api/deezer/preview?artist=A&track=B",
  ]) {
    const signed = signing.signMediaPath(path, created.id);
    assert.ok(signed);
    const played = await previews.request(signed);
    assert.equal(played.status, 200);
    assert.equal(await played.text(), String(created.id));

    const other = signed.replace(/(track(Name)?=)B/, "$1C");
    assert.notEqual(other, signed);
    assert.equal((await previews.request(other)).status, 401);
    assert.equal((await previews.request(`${signed}&prepare=buffer`)).status, 401);
  }
});
