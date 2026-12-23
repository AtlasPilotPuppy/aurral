import * as v from "valibot";
import { http } from "../../../lib/http.ts";
import { stationStreamPath } from "../../../lib/media/paths.ts";
import { db } from "../../config/db-sqlite.ts";
import type { MediaStationsRow } from "../../db/rows.ts";

const DIRECTORY = "https://all.api.radio-browser.info/json/stations/search";
const SEARCH_LIMIT = 40;

type StationRow = MediaStationsRow;
type NewStation = Omit<StationRow, "id">;

const text = v.fallback(v.pipe(v.string(), v.trim(), v.maxLength(2048)), "");
const directoryStation = v.object({
  name: text,
  url_resolved: text,
  homepage: v.optional(text, ""),
  favicon: v.optional(text, ""),
  countrycode: v.optional(text, ""),
  codec: v.optional(text, ""),
  bitrate: v.optional(v.fallback(v.number(), 0), 0),
  hls: v.optional(v.fallback(v.number(), 0), 0),
});
const directoryResult = v.array(directoryStation);

export const isStreamUrl = (value: string) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

const save = db.prepare<NewStation, { id: number }>(
  `INSERT INTO media_stations (owner_id, url, name, homepage, favicon, country, codec, bitrate)
   VALUES (@owner_id, @url, @name, @homepage, @favicon, @country, @codec, @bitrate)
   ON CONFLICT(url, ifnull(owner_id, 0)) DO UPDATE SET name = excluded.name
   RETURNING id`,
);

const view = (row: StationRow, favorite: boolean) => ({
  id: row.id,
  name: row.name,
  homepage: row.homepage,
  favicon: row.favicon,
  country: row.country,
  codec: row.codec,
  bitrate: row.bitrate,
  favorite,
  streamPath: stationStreamPath(row.id),
});

export const getStation = (userId: number, id: number) =>
  db
    .prepare<[number, number], StationRow>(
      "SELECT * FROM media_stations WHERE id = ? AND (owner_id IS NULL OR owner_id = ?)",
    )
    .get(id, userId);

const favoriteRows = (userId: number) =>
  db
    .prepare<[number], StationRow>(
      `SELECT s.* FROM media_stations s
       JOIN media_station_favorites f ON f.station_id = s.id
       WHERE f.user_id = ? ORDER BY s.name COLLATE NOCASE`,
    )
    .all(userId);

export const listFavoriteStations = (userId: number) =>
  favoriteRows(userId).map((row) => view(row, true));

export const listFavoriteStationLinks = (userId: number) =>
  favoriteRows(userId).map(({ id, name, url, homepage }) => ({ id, name, url, homepage }));

export function setFavoriteStation(userId: number, stationId: number, favorite: boolean) {
  if (!getStation(userId, stationId)) return false;
  db.prepare(
    favorite
      ? "INSERT OR IGNORE INTO media_station_favorites (user_id, station_id) VALUES (?, ?)"
      : "DELETE FROM media_station_favorites WHERE user_id = ? AND station_id = ?",
  ).run(userId, stationId);
  return true;
}

export function addStation(userId: number, url: string, name: string) {
  const saved = save.get({
    owner_id: userId,
    url,
    name,
    homepage: null,
    favicon: null,
    country: null,
    codec: null,
    bitrate: null,
  });
  if (!saved) throw new Error("Could not save the station");
  setFavoriteStation(userId, saved.id, true);
  const row = getStation(userId, saved.id);
  return row ? view(row, true) : null;
}

export async function searchStations(userId: number, query: string) {
  const response = await http.get(DIRECTORY, {
    query: {
      name: query,
      hidebroken: "true",
      order: "clickcount",
      reverse: "true",
      limit: SEARCH_LIMIT,
    },
    headers: { "User-Agent": "Aurral" },
    timeoutMs: 10_000,
  });
  const playable = v
    .parse(directoryResult, response.data)
    .filter((item) => item.name && !item.hls && isStreamUrl(item.url_resolved));
  const favorites = new Set(favoriteRows(userId).map((row) => row.id));
  return db.transaction(() =>
    playable.flatMap((item) => {
      const saved = save.get({
        owner_id: null,
        url: item.url_resolved,
        name: item.name,
        homepage: item.homepage || null,
        favicon: item.favicon || null,
        country: item.countrycode || null,
        codec: item.codec || null,
        bitrate: item.bitrate || null,
      });
      const row = saved && getStation(userId, saved.id);
      return row ? [view(row, favorites.has(row.id))] : [];
    }),
  )();
}
