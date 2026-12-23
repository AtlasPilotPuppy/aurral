import { Hono } from "hono";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { requireAuth, requireStreamAuth } from "../middleware/guards.ts";
import type { AppEnv, RequestUser } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { relayPublicStream } from "../services/media/publicStream.ts";
import {
  addStation,
  getStation,
  isStreamUrl,
  listFavoriteStations,
  searchStations,
  setFavoriteStation,
} from "../services/media/stations.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";

const searchQuery = v.object({ q: v.pipe(v.string(), v.trim(), v.minLength(2), v.maxLength(80)) });
const newStation = v.object({
  url: v.pipe(v.string(), v.trim(), v.maxLength(2048), v.check(isStreamUrl, "Enter a web address")),
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120)),
});

const notFound = { error: "Station not found" };

const userId = (user: RequestUser | undefined) => Number(user?.id);

const setFavorite = (user: RequestUser | undefined, id: string, favorite: boolean) =>
  setFavoriteStation(userId(user), Number(id), favorite);

export default new Hono<AppEnv>()
  .basePath("/media")
  .get("/stations", requireAuth, (c) =>
    c.json({ favorites: listFavoriteStations(userId(c.get("user"))) }),
  )
  .get("/stations/search", requireAuth, validate("query", searchQuery), async (c) => {
    try {
      return c.json(
        { stations: await searchStations(userId(c.get("user")), c.req.valid("query").q) },
        200,
      );
    } catch (error) {
      return c.json({ error: "Station search failed", message: asAppError(error)?.message }, 502);
    }
  })
  .post("/stations", requireAuth, validate("json", newStation), (c) => {
    const { url, name } = c.req.valid("json");
    return c.json(addStation(userId(c.get("user")), url, name), 201);
  })
  .put("/stations/:id/favorite", requireAuth, (c) =>
    setFavorite(c.get("user"), c.req.param("id"), true)
      ? c.json({ favorite: true }, 200)
      : c.json(notFound, 404),
  )
  .delete("/stations/:id/favorite", requireAuth, (c) =>
    setFavorite(c.get("user"), c.req.param("id"), false)
      ? c.json({ favorite: false }, 200)
      : c.json(notFound, 404),
  )
  .get("/stream/station/:id", requireStreamAuth, async (c) => {
    const station = getStation(userId(c.get("user")), Number(c.req.param("id")));
    if (!station) return c.json(notFound, 404);
    const sent = await sendViaNode(c, relayPublicStream, station.url);
    return sent || c.json({ error: "The station did not send audio" }, 502);
  });
