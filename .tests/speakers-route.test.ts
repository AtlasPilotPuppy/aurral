import assert from "node:assert/strict";
import * as v from "valibot";
import { afterAll, afterEach, beforeAll, test } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "./helpers/backendTestHarness.ts";
import { startFakeHomeAssistant } from "./helpers/fakeHomeAssistant.ts";
import { signedInAs } from "./helpers/honoApp.ts";
import { testUser } from "./helpers/userFixtures.ts";

const [state, { db }, { dbOps }, { default: speakers }, runtime, { websocketService }] =
  await setupIsolatedBackend(
    "speakers-route",
    () => import("../backend/config/db-sqlite.ts"),
    () => import("../backend/db/helpers/index.ts"),
    () => import("../backend/routes/speakers.ts"),
    () => import("../backend/services/speakers/speakerRuntime.ts"),
    () => import("../backend/services/websocketService.ts"),
  );

beforeAll(() => resetDatabase(db));
afterEach(() => runtime.stopSpeakers());
afterAll(() => cleanupIsolatedState(state));

const admin = () => signedInAs(testUser(1, { role: "admin" })).route("/", speakers);
const call = async (
  app: ReturnType<typeof admin>,
  path: string,
  method: string,
  body?: unknown,
) => {
  const response = await app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text || "null"), text };
};

test("only an admin can read or change the speaker settings", async () => {
  const user = signedInAs(testUser(7)).route("/", speakers);
  assert.equal((await user.request("/speakers")).status, 403);
  assert.equal((await user.request("/speakers", { method: "PUT", body: "{}" })).status, 403);
  assert.equal(
    (await user.request("/speakers/players", { method: "POST", body: "{}" })).status,
    403,
  );
  assert.equal((await signedInAs(undefined).route("/", speakers).request("/speakers")).status, 401);
});

test("speakers start switched off and the token never comes back out", async () => {
  const first = await call(admin(), "/speakers", "GET");
  assert.deepEqual(first.body, {
    enabled: false,
    haUrl: "",
    externalBaseUrl: "",
    entities: [],
    tokenSet: false,
    status: { state: "off", error: null },
  });

  const saved = await call(admin(), "/speakers", "PUT", {
    haUrl: " http://192.168.1.20:8123/ ",
    token: "secret-long-lived-token",
    externalBaseUrl: "http://192.168.1.20:3001/",
    entities: ["media_player.kitchen"],
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.haUrl, "http://192.168.1.20:8123");
  assert.equal(saved.body.externalBaseUrl, "http://192.168.1.20:3001");
  assert.equal(saved.body.tokenSet, true);
  assert.equal(saved.body.enabled, false);
  assert.equal(saved.text.includes("secret-long-lived-token"), false);
  assert.equal((await call(admin(), "/speakers", "GET")).text.includes("secret-long-lived"), false);

  const stored = JSON.stringify(dbOps.getJSONSetting("speakers", v.unknown()));
  assert.equal(stored.includes("secret-long-lived-token"), false, "the token is encrypted at rest");
  assert.match(stored, /"token":"[^"]+"/);

  const kept = await call(admin(), "/speakers", "PUT", { enabled: false });
  assert.equal(kept.body.tokenSet, true);
  const cleared = await call(admin(), "/speakers", "PUT", { token: "" });
  assert.equal(cleared.body.tokenSet, false);
});

test("bad addresses and entity ids are refused", async () => {
  for (const body of [
    { haUrl: "192.168.1.20:8123" },
    { haUrl: "ftp://ha.local" },
    { externalBaseUrl: "not a url" },
    { entities: ["light.kitchen"] },
    { entities: ["media_player.Kitchen Speaker"] },
  ]) {
    assert.equal((await call(admin(), "/speakers", "PUT", body)).status, 400, JSON.stringify(body));
  }
});

test("saving with the switch on starts hosting the chosen speakers", async () => {
  const ha = await startFakeHomeAssistant();
  ha.setEntity("media_player.kitchen", "idle", { friendly_name: "Kitchen" });
  try {
    const saved = await call(admin(), "/speakers", "PUT", {
      enabled: true,
      haUrl: ha.url,
      token: "good-token",
      entities: ["media_player.kitchen"],
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(
      websocketService.speakers.roster().map((device) => device.clientId),
      ["speaker:media_player.kitchen"],
    );
    await ha.whenClients(1);

    await call(admin(), "/speakers", "PUT", { enabled: false });
    assert.deepEqual(websocketService.speakers.roster(), []);
    await ha.whenClients(0);
  } finally {
    await ha.stop();
  }
});

test("finding speakers uses the saved or typed credentials and reports Home Assistant's answer", async () => {
  const ha = await startFakeHomeAssistant();
  ha.setEntity("media_player.kitchen", "idle", {
    friendly_name: "Kitchen",
    mass_player_type: "player",
  });
  ha.setEntity("media_player.tv", "off", { friendly_name: "TV" });
  ha.setEntity("light.lamp", "on");
  try {
    const typed = await call(admin(), "/speakers/players", "POST", {
      haUrl: ha.url,
      token: "good-token",
    });
    assert.equal(typed.status, 200);
    assert.deepEqual(
      typed.body.players.map((player: { entityId: string }) => player.entityId),
      ["media_player.kitchen", "media_player.tv"],
    );

    const refused = await call(admin(), "/speakers/players", "POST", {
      haUrl: ha.url,
      token: "wrong",
    });
    assert.equal(refused.status, 502, "never 401: the browser would treat that as a lost session");
    assert.match(refused.body.message, /Invalid access token/);

    await call(admin(), "/speakers", "PUT", { haUrl: ha.url, token: "good-token" });
    const saved = await call(admin(), "/speakers/players", "POST", {});
    assert.equal(saved.body.players.length, 2);

    await call(admin(), "/speakers", "PUT", { token: "" });
    const none = await call(admin(), "/speakers/players", "POST", {});
    assert.equal(none.status, 400);
  } finally {
    await ha.stop();
  }
});

test("the saved token is only ever sent to the address it was saved for", async () => {
  const ha = await startFakeHomeAssistant();
  const other = await startFakeHomeAssistant();
  try {
    await call(admin(), "/speakers", "PUT", { haUrl: ha.url, token: "good-token" });

    const elsewhere = await call(admin(), "/speakers/players", "POST", { haUrl: other.url });
    assert.equal(elsewhere.status, 400, "the saved token must not go to a typed address");
    const same = await call(admin(), "/speakers/players", "POST", { haUrl: ha.url });
    assert.equal(same.status, 200);

    const kept = await call(admin(), "/speakers", "PUT", { haUrl: `${ha.url}/` });
    assert.equal(kept.body.tokenSet, true);
    const moved = await call(admin(), "/speakers", "PUT", { haUrl: other.url });
    assert.equal(moved.body.tokenSet, false, "a new address needs its own token");

    await call(admin(), "/speakers", "PUT", { haUrl: ha.url, token: "good-token" });
    await call(admin(), "/speakers", "PUT", { haUrl: "" });
    const blanked = await call(admin(), "/speakers", "PUT", { haUrl: other.url });
    assert.equal(blanked.body.tokenSet, false, "clearing the address first changes nothing");
  } finally {
    await ha.stop();
    await other.stop();
  }
});
