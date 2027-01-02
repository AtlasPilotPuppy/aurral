// Fork only: Tidal's songs in search. Tidarr is a plugin now, and a plugin can't
// add songs to search, so this asks Tidarr with the address and key the plugin holds.

import * as v from "valibot";
import { http } from "../../lib/http.ts";
import { dbOps } from "../db/helpers/index.ts";
import { lenient, lenientText, readMany, readOne } from "./integrationData.ts";
import { activePlugin } from "./plugins/pluginStore.ts";

const SONG_SEARCH_PATH = "/proxy/tidal/v1/search";
// Song search sits on the search path of every user, so it gets a short deadline of its own.
const SONG_SEARCH_TIMEOUT_MS = 6000;
const SONG_SEARCH_LIMIT = 30;

const songSchema = v.looseObject({
  id: v.number(),
  title: v.string(),
  duration: lenient(v.number()),
  popularity: lenient(v.number()),
  version: lenient(v.nullable(v.string())),
  artists: v.fallback(v.array(v.looseObject({ name: v.string(), type: lenientText })), []),
  album: lenient(
    v.nullable(
      v.looseObject({
        title: lenientText,
        cover: lenient(v.nullable(v.string())),
        releaseDate: lenientText,
      }),
    ),
  ),
});

const songSearchSchema = v.looseObject({
  tracks: v.looseObject({ items: v.array(v.unknown()) }),
});

export type TidalSong = {
  id: string;
  title: string;
  artistName: string;
  albumTitle: string | null;
  coverUrl: string | null;
  releaseYear: string | null;
  durationMs: number | null;
  popularity: number;
};

type SongItem = v.InferOutput<typeof songSchema>;

// A song is credited to its main artists, else to all of them.
function songArtistName(song: SongItem) {
  const main = song.artists.filter((artist) => artist.type === "MAIN");
  return (main.length ? main : song.artists).map((artist) => artist.name.trim()).join(", ");
}

function songAlbumFields(album: SongItem["album"]) {
  const cover = album?.cover?.trim();
  return {
    albumTitle: album?.title?.trim() || null,
    coverUrl: cover
      ? `https://resources.tidal.com/images/${cover.replaceAll("-", "/")}/320x320.jpg`
      : null,
    releaseYear: album?.releaseDate?.slice(0, 4) || null,
  };
}

function toTidalSong(song: SongItem): TidalSong {
  const version = song.version?.trim();
  return {
    id: String(song.id),
    title: version ? `${song.title.trim()} (${version})` : song.title.trim(),
    artistName: songArtistName(song),
    ...songAlbumFields(song.album),
    durationMs: song.duration ? Math.round(song.duration * 1000) : null,
    popularity: song.popularity ?? 0,
  };
}

// The plugin's address and key, or the built-in integration's until it has moved.
function connection() {
  const stored = dbOps.getSettings().integrations.tidarr;
  const from = activePlugin("tidarr")?.settings ?? (stored?.enabled ? stored : null);
  const url = String(from?.url ?? "")
    .trim()
    .replace(/\/+$/, "");
  const apiKey = String(from?.apiKey ?? "").trim();
  return url && apiKey ? { url, apiKey } : null;
}

// Off unless the admin turned it on: no other search makes a call to Tidal.
export function tidalSongSearchEnabled() {
  const { general, tidarr } = dbOps.getSettings().integrations;
  const wanted = general?.searchTidalSongs === true || tidarr?.searchSongs === true;
  return wanted && connection() !== null;
}

export async function searchTidalSongs(query: string, { signal }: { signal?: AbortSignal } = {}) {
  const tidarr = connection();
  if (!tidarr) return [];
  const response = await http.get(`${tidarr.url}${SONG_SEARCH_PATH}`, {
    // Tidarr's proxy forwards the address to Tidal, so the key must not be in it.
    headers: { "X-Api-Key": tidarr.apiKey },
    query: {
      query,
      types: "TRACKS",
      limit: String(SONG_SEARCH_LIMIT),
      countryCode: "US",
    },
    timeoutMs: SONG_SEARCH_TIMEOUT_MS,
    signal,
  });
  const source = { service: "Tidarr", endpoint: SONG_SEARCH_PATH };
  const { tracks } = readOne(songSearchSchema, response.data, source);
  return readMany(songSchema, tracks.items, source).map(toTidalSong);
}
