import * as v from "valibot";
import type { XMLParser } from "fast-xml-parser";
import { http, isServiceUnavailable, waitBeforeRetry } from "../../lib/http.ts";
import { SabnzbdClient } from "./sabnzbdClient.ts";
import { dbOps } from "../db/helpers/index.ts";
import { lenient, lenientText, readMany, readOne } from "./integrationData.ts";

export const tidarrSettings = Object.freeze({
  key: "tidarr",
  label: "Tidarr",
  subtitle: "Tidal",
  enabledDefault: false,
  testRequiresEnabled: true,
  fields: Object.freeze([
    Object.freeze({ key: "enabled", label: "Enable Tidarr", type: "toggle" }),
    Object.freeze({
      key: "url",
      label: "Server URL",
      type: "url",
      required: true,
      section: "Connection",
      placeholder: "http://localhost:8484",
    }),
    Object.freeze({
      key: "apiKey",
      label: "API key",
      type: "password",
      required: true,
      secret: true,
      section: "Connection",
    }),
    Object.freeze({
      key: "searchSongs",
      label: "Also search Tidal for songs",
      type: "toggle",
      hint: "Adds Tidal's songs to search when the catalogue lacks them, such as songs written in another script or covers by other artists. Each search asks Tidal once more, through Tidarr.",
    }),
    Object.freeze({
      key: "acceptLossy",
      label: "Accept lossy Tidal albums",
      type: "toggle",
      hint: "Tidal serves some albums, such as old Indian classical series, only as 96 kbps AAC that Aurral cannot rate. Off skips them before anything downloads.",
    }),
    Object.freeze({
      key: "priority",
      label: "Track priority",
      type: "number",
      min: 1,
      max: 1000,
      advanced: true,
    }),
    Object.freeze({
      key: "albumPriority",
      label: "Album priority",
      type: "number",
      min: 1,
      max: 1000,
      advanced: true,
      hint: "Empty uses track priority.",
    }),
  ]),
  defaults: Object.freeze({
    enabled: false,
    url: "",
    apiKey: "",
    priority: 20,
  }),
  validation: Object.freeze({ required: ["url", "apiKey"], url: ["url"] }),
  testConnection: true,
});

const RELEASE_GUID = /^(\d+)-(hires_lossless|lossless|high|low)$/;
const SEARCH_PATH = "/api/lidarr";
const SONG_SEARCH_PATH = "/proxy/tidal/v1/search";
// Song search sits on the search path of every user, so it gets a short deadline of its own.
const SONG_SEARCH_TIMEOUT_MS = 6000;
const SONG_SEARCH_LIMIT = 30;

const SEARCH_RETRIES = 2;

const ALBUM_PATH = "/proxy/tidal/v1/albums";
const ALBUM_TRACKS_LIMIT = 100;
// A lossy Tidal listing is cheap to check, so a slow answer is not worth waiting for.
const ALBUM_QUALITY_TIMEOUT_MS = 6000;
const ALBUM_QUALITY_TTL_MS = 60 * 60 * 1000;
// Tidal's own label for a stream that is AAC at 96 to 320 kbps. Tidarr's tiddl saves it as 96 kbps HE-AAC.
const LOSSY_TIDAL_QUALITIES = new Set(["HIGH", "LOW"]);

export const isLossyTidalQuality = (quality: string | null | undefined) =>
  LOSSY_TIDAL_QUALITIES.has(String(quality || "").toUpperCase());

export const tidalAlbumId = (guid: string | null | undefined) =>
  RELEASE_GUID.exec(
    String(guid || "")
      .trim()
      .toLowerCase(),
  )?.[1] ?? null;

// Tidal lists a Dolby Atmos album beside its stereo one under the same name.
// Tidarr's own filter skips every Atmos track by default, so that listing
// downloads nothing and is only worth a try after the stereo ones.
export const isAtmosListing = (title: string | null | undefined) =>
  /\batmos\b/iu.test(String(title || ""));

// Tidarr lists an album once per quality, and every listing downloads as the same item.
export function releaseIdentity(guid: string | null | undefined) {
  const id = String(guid || "")
    .trim()
    .toLowerCase();
  const tidalAlbum = RELEASE_GUID.exec(id)?.[1];
  return tidalAlbum ? `tidarr:${tidalAlbum}` : id;
}

let feedParserReady: Promise<XMLParser> | undefined;
const getFeedParser = () =>
  (feedParserReady ??= import("fast-xml-parser").then(
    ({ XMLParser: Parser }) =>
      new Parser({
        ignoreAttributes: false,
        attributeNamePrefix: "",
        parseTagValue: false,
        parseAttributeValue: false,
        isArray: (name) => name === "item" || name === "newznab:attr",
      }),
  ));

const feedSchema = v.looseObject({
  rss: v.looseObject({
    channel: v.looseObject({ item: v.optional(v.array(v.unknown()), []) }),
  }),
});

const itemSchema = v.looseObject({
  title: v.string(),
  guid: v.union([
    v.string(),
    v.pipe(
      v.looseObject({ "#text": v.string() }),
      v.transform((node) => node["#text"]),
    ),
  ]),
  "newznab:attr": v.optional(v.array(v.looseObject({ name: v.string(), value: v.string() })), []),
});

const settingsSchema = v.looseObject({ noToken: v.optional(v.boolean()) });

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

const albumSchema = v.looseObject({ audioQuality: lenientText });

const albumTracksSchema = v.looseObject({
  items: v.array(v.unknown()),
  totalNumberOfItems: lenient(v.number()),
});

const albumTrackSchema = v.looseObject({
  title: v.string(),
  version: lenient(v.nullable(v.string())),
  duration: lenient(v.number()),
  trackNumber: lenient(v.number()),
  volumeNumber: lenient(v.number()),
  isrc: lenient(v.nullable(v.string())),
  artists: v.fallback(v.array(v.looseObject({ name: v.string() })), []),
  album: lenient(v.nullable(v.looseObject({ title: lenientText }))),
});

// `title` is how Tidarr writes it into the file, with the version in brackets.
export type TidalAlbumTrack = {
  title: string;
  album: string | null;
  durationMs: number | null;
  trackNumber: number | null;
  discNumber: number | null;
  artists: string[];
  isrc: string | null;
};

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

type TidarrConfig = NonNullable<ConstructorParameters<typeof SabnzbdClient>[0]> & {
  searchSongs?: boolean;
  acceptLossy?: boolean;
};

const albumQualityCache = new Map<string, { quality: string | null; until: number }>();
const albumTracksCache = new Map<string, { tracks: TidalAlbumTrack[] | null; until: number }>();

export class TidarrClient extends SabnzbdClient {
  constructor(config: ConstructorParameters<typeof SabnzbdClient>[0] = null) {
    super(config, "tidarr");
  }

  _get(path: string, query: Record<string, string> = {}, responseType?: "buffer") {
    const { url, apiKey } = this._getSettings();
    return http.get(`${url}${path}`, {
      query: { ...query, apikey: apiKey },
      timeoutMs: 45000,
      responseType,
    });
  }

  // Off unless the admin turned it on: no other search makes a call to Tidal.
  songSearchEnabled() {
    const config: TidarrConfig | null =
      this._config ?? dbOps.getSettings().integrations.tidarr ?? null;
    return this.isConfigured() && config?.searchSongs === true;
  }

  acceptsLossy() {
    const config: TidarrConfig | null =
      this._config ?? dbOps.getSettings().integrations.tidarr ?? null;
    return config?.acceptLossy === true;
  }

  // Tidarr's own album search lists made-up qualities for every album, so only Tidal knows.
  // A failed lookup answers null: an album that cannot be checked is still tried.
  async albumAudioQuality(albumId: string, { signal }: { signal?: AbortSignal } = {}) {
    const cached = albumQualityCache.get(albumId);
    if (cached && cached.until > Date.now()) return cached.quality;
    try {
      const { url, apiKey } = this._getSettings();
      const response = await http.get(`${url}${ALBUM_PATH}/${encodeURIComponent(albumId)}`, {
        query: { countryCode: "US", apikey: apiKey },
        timeoutMs: ALBUM_QUALITY_TIMEOUT_MS,
        signal,
      });
      const quality =
        readOne(albumSchema, response.data, { service: "Tidarr", endpoint: ALBUM_PATH })
          .audioQuality?.trim()
          .toUpperCase() || null;
      albumQualityCache.set(albumId, { quality, until: Date.now() + ALBUM_QUALITY_TTL_MS });
      return quality;
    } catch {
      return null;
    }
  }

  // The albums among these that Tidal serves only as lossy AAC. Empty when lossy is accepted.
  async lossyAlbums(albumIds: string[]) {
    if (this.acceptsLossy()) return new Set<string>();
    const unique = [...new Set(albumIds)];
    const qualities = await Promise.all(unique.map((id) => this.albumAudioQuality(id)));
    return new Set(unique.filter((_, index) => isLossyTidalQuality(qualities[index])));
  }

  // The tracks Tidal lists on an album. A lookup that fails, or that does not return the whole list, answers null:
  // an album that cannot be checked is still tried.
  async albumTracks(albumId: string, { signal }: { signal?: AbortSignal } = {}) {
    const cached = albumTracksCache.get(albumId);
    if (cached && cached.until > Date.now()) return cached.tracks;
    try {
      const { url, apiKey } = this._getSettings();
      const response = await http.get(`${url}${ALBUM_PATH}/${encodeURIComponent(albumId)}/tracks`, {
        query: { countryCode: "US", limit: String(ALBUM_TRACKS_LIMIT), apikey: apiKey },
        timeoutMs: ALBUM_QUALITY_TIMEOUT_MS,
        signal,
      });
      const source = { service: "Tidarr", endpoint: `${ALBUM_PATH}/tracks` };
      const list = readOne(albumTracksSchema, response.data, source);
      const complete =
        list.totalNumberOfItems == null || list.totalNumberOfItems <= list.items.length;
      const tracks = complete
        ? readMany(albumTrackSchema, list.items, source).map((track) => {
            const version = track.version?.trim();
            return {
              title: version ? `${track.title.trim()} (${version})` : track.title.trim(),
              album: track.album?.title?.trim() || null,
              durationMs: track.duration ? Math.round(track.duration * 1000) : null,
              trackNumber: track.trackNumber || null,
              discNumber: track.volumeNumber || null,
              isrc: track.isrc?.trim() || null,
              artists: track.artists.map((artist) => artist.name.trim()).filter(Boolean),
            };
          })
        : null;
      albumTracksCache.set(albumId, { tracks, until: Date.now() + ALBUM_QUALITY_TTL_MS });
      return tracks;
    } catch {
      return null;
    }
  }

  async searchSongs(query: string, { signal }: { signal?: AbortSignal } = {}) {
    const { url, apiKey } = this._getSettings();
    const response = await http.get(`${url}${SONG_SEARCH_PATH}`, {
      query: {
        query,
        types: "TRACKS",
        limit: String(SONG_SEARCH_LIMIT),
        countryCode: "US",
        apikey: apiKey,
      },
      timeoutMs: SONG_SEARCH_TIMEOUT_MS,
      signal,
    });
    const source = { service: "Tidarr", endpoint: SONG_SEARCH_PATH };
    const { tracks } = readOne(songSearchSchema, response.data, source);
    return readMany(songSchema, tracks.items, source).map(toTidalSong);
  }

  // Tidarr restarting or dropping a connection should not send an album to the next source.
  async _searchWithRetry(query: string) {
    for (let retryCount = 0; ; retryCount += 1) {
      try {
        return await this._get(SEARCH_PATH, { t: "search", q: query });
      } catch (error) {
        if (retryCount >= SEARCH_RETRIES || !isServiceUnavailable(error)) throw error;
        await waitBeforeRetry(retryCount + 1);
      }
    }
  }

  async search(query: string) {
    const { url } = this._getSettings();
    const response = await this._searchWithRetry(query);
    const source = { service: "Tidarr", endpoint: SEARCH_PATH };
    const feedParser = await getFeedParser();
    const feed = readOne(feedSchema, feedParser.parse(String(response.data ?? "")), source);
    return readMany(itemSchema, feed.rss.channel.item, source).flatMap((item) => {
      const guid = item.guid.trim();
      const [, album, quality] = RELEASE_GUID.exec(guid) ?? [];
      if (!album || !quality) return [];
      const attrs = new Map(item["newznab:attr"].map((attr) => [attr.name, attr.value]));
      return [
        {
          guid,
          title: item.title.trim(),
          size: Number(attrs.get("size")) || 0,
          downloadUrl: `${url}${SEARCH_PATH}/download/${album}/${quality}`,
          indexerId: null,
          indexer: "Tidarr",
          protocol: "usenet",
          categories: [Number(attrs.get("category"))].filter(Number.isFinite),
          tracks: Number(attrs.get("tracks")) || null,
          artist: attrs.get("artist")?.trim() || null,
          album: attrs.get("album")?.trim() || null,
        },
      ];
    });
  }

  async fetchNzb(guid: string | null | undefined) {
    const [, album, quality] = RELEASE_GUID.exec(String(guid || "").trim()) ?? [];
    if (!album || !quality) throw new Error("This is not a Tidarr release");
    const response = await this._get(`${SEARCH_PATH}/download/${album}/${quality}`, {}, "buffer");
    const content = Buffer.isBuffer(response.data) ? response.data : Buffer.alloc(0);
    if (!/<nzb[\s>]/u.test(content.subarray(0, 65536).toString("utf8"))) {
      throw new Error("Tidarr did not return an NZB file");
    }
    return content;
  }

  async testConnection(options: { force?: boolean } = {}) {
    const result = await super.testConnection(options);
    if (!result.ok) return result;
    const settings = await this._get("/api/settings").catch(() => null);
    const parsed = v.safeParse(settingsSchema, settings?.data);
    if (!parsed.success || parsed.output.noToken !== true) return result;
    return {
      ...result,
      warning: true,
      message: "Tidarr is connected, but it is not signed in to Tidal. Sign in from Tidarr.",
    };
  }
}

export const tidarrClient = new TidarrClient();
