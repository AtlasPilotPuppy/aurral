import assert from "node:assert/strict";
import { getRequestListener } from "@hono/node-server";
import { afterAll, test } from "vite-plus/test";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [state, , { dbOps, userOps }, { hashPassword }, { createSession }, signing, { app }] =
  await setupIsolatedBackend(
    "subsonic-request-limit",
    () => import("../../backend/config/db-sqlite.ts"),
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/passwordHash.ts"),
    () => import("../../backend/config/session-helpers.ts"),
    () => import("../../backend/services/speakers/signedUrl.ts"),
    () => import("../../backend/app.ts"),
  );

dbOps.updateSettings({
  onboardingComplete: true,
  security: { localNetworkBypass: { enabled: false } },
});
const server = await createMockHttpServer(getRequestListener(app.fetch));

afterAll(async () => {
  await server.close();
  await cleanupIsolatedState(state);
});

function account(name: string) {
  const user = userOps.createUser(name, hashPassword("password123"));
  assert.ok(user);
  return user;
}

const status = async (path: string, headers?: Record<string, string>) => {
  const response = await fetch(server.url + path, { headers });
  await response.arrayBuffer();
  return response.status;
};

const rest = (user: string, method: string) =>
  `/rest/${method}?u=${user}&p=password123&v=1.16.1&c=test&f=json&id=missing`;

async function statuses(path: string, count: number, headers?: Record<string, string>) {
  const seen = new Set<number>();
  for (let sent = 0; sent < count; sent += 50) {
    const batch = Array.from({ length: Math.min(50, count - sent) }, () => status(path, headers));
    for (const code of await Promise.all(batch)) seen.add(code);
  }
  return [...seen];
}

// A Music Assistant sync of about 3,000 albums sends two requests for each album.
test("a full library sync is not cut off, and leaves the account able to play and browse", async () => {
  const user = account("sync");
  const web = { authorization: `Bearer ${createSession(user.id).token}` };

  assert.deepEqual(await statuses(rest("sync", "ping"), 9000), [200]);
  assert.equal(await status("/api/auth/me", web), 200);
  for (const media of ["stream", "download", "getCoverArt"]) {
    assert.notEqual(await status(rest("sync", media)), 429, media);
  }
}, 120_000);

test("Subsonic metadata requests are still limited for each account", async () => {
  account("runaway");

  assert.deepEqual(await statuses(rest("runaway", "ping"), 20_000), [200]);
  assert.equal(await status(rest("runaway", "ping")), 429);
  assert.notEqual(await status(rest("runaway", "stream")), 429);
}, 180_000);

test("a signed speaker link still plays when its owner's request budget is spent", async () => {
  const user = account("speaker");
  const web = { authorization: `Bearer ${createSession(user.id).token}` };
  assert.deepEqual(await statuses("/api/auth/me", 5000, web), [200]);
  assert.equal(await status("/api/auth/me", web), 429);

  const link = signing.signMediaPath("/api/library/stream/1/1", user.id);
  assert.ok(link);
  assert.notEqual(await status(link), 429);
}, 120_000);
