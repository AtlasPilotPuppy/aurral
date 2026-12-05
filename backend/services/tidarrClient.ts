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

type TidarrConfig = NonNullable<ConstructorParameters<typeof SabnzbdClient>[0]> & {
  searchSongs?: boolean;
};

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
      this._config ?? dbOps.getSettings()?.integrations?.tidarr ?? null;
    return this.isConfigured() && config?.searchSongs === true;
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
    return readMany(songSchema, tracks.items, source).map((song): TidalSong => {
      const main = song.artists.filter((artist) => artist.type === "MAIN");
      const credited = (main.length ? main : song.artists).map((artist) => artist.name.trim());
      const version = song.version?.trim();
      const cover = song.album?.cover?.trim();
      return {
        id: String(song.id),
        title: version ? `${song.title.trim()} (${version})` : song.title.trim(),
        artistName: credited.join(", "),
        albumTitle: song.album?.title?.trim() || null,
        coverUrl: cover
          ? `https://resources.tidal.com/images/${cover.replaceAll("-", "/")}/320x320.jpg`
          : null,
        releaseYear: song.album?.releaseDate?.slice(0, 4) || null,
        durationMs: song.duration ? Math.round(song.duration * 1000) : null,
        popularity: song.popularity ?? 0,
      };
    });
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
