import { Hono } from "hono";
import * as v from "valibot";
import { requireAdmin, requireAuth } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import {
  getSpeakerSettings,
  getSpeakerToken,
  hasSpeakerToken,
  saveSpeakerSettings,
} from "../services/speakers/speakerSettings.ts";
import {
  getSpeakerStatus,
  listHomeAssistantPlayers,
  speakerErrorMessage,
  syncSpeakers,
} from "../services/speakers/speakerRuntime.ts";

const address = v.pipe(
  v.string(),
  v.trim(),
  v.transform((value) => value.replace(/\/+$/, "")),
  v.check(
    (value) => value === "" || /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/i.test(value),
    "Enter a full address such as http://192.168.1.20:8123",
  ),
  v.maxLength(300),
);

const updateBody = v.object({
  enabled: v.optional(v.boolean()),
  haUrl: v.optional(address),
  token: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(4000))),
  externalBaseUrl: v.optional(address),
  entities: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.regex(/^media_player\.[a-z0-9_]+$/))), v.maxLength(50)),
  ),
});

const playersBody = v.object({
  haUrl: v.optional(address),
  token: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(4000))),
});

const view = () => {
  const settings = getSpeakerSettings();
  return { ...settings, tokenSet: hasSpeakerToken(), status: getSpeakerStatus() };
};

export default new Hono<AppEnv>()
  .basePath("/speakers")
  .use(requireAuth, requireAdmin)
  .get("/", (c) => c.json(view()))
  .put("/", validate("json", updateBody), async (c) => {
    saveSpeakerSettings(c.req.valid("json"));
    await syncSpeakers();
    return c.json(view());
  })
  .post("/players", validate("json", playersBody), async (c) => {
    const body = c.req.valid("json");
    const saved = getSpeakerSettings().haUrl;
    const url = body.haUrl || saved;
    const token = body.token || (url === saved ? getSpeakerToken() : "");
    if (!url || !token) {
      return c.json(
        { error: "missing_settings", message: "Enter the Home Assistant address and token first" },
        400,
      );
    }
    try {
      return c.json({ players: await listHomeAssistantPlayers(url, token) }, 200);
    } catch (error) {
      return c.json({ error: "home_assistant", message: speakerErrorMessage(error) }, 502);
    }
  });
