import { dbOps } from "../../db/helpers/index.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { searchTidalSongs, tidalSongSearchEnabled, type TidalSong } from "../tidalSongSearch.ts";
import { searchMusicBrainzRecordings } from "./musicbrainzRecordings.ts";
import { pairRecordingsWithVideos } from "./pairVideos.ts";
import { searchYoutubeSongs } from "./youtubeSongs.ts";
import type { ExtraSong } from "../../../lib/extraSearchSongs.ts";
import { MATCH, albumSearchTexts, bestMatch, parseSearchQuery } from "../../../lib/searchText.ts";
import type { TrackSearchResult } from "../unifiedSearchService.ts";

function toTidalSong(song: TidalSong): TrackSearchResult {
  return {
    type: "track",
    source: "tidal",
    id: `tidal:${song.id}`,
    key: `tidal:${song.id}`,
    title: song.title,
    artistName: song.artistName,
    albumTitle: song.albumTitle,
    albumMbid: null,
    libraryAlbumId: null,
    streamPath: null,
    trackMbid: null,
    artistMbid: null,
    releaseYear: song.releaseYear,
    durationMs: song.durationMs,
    coverUrl: song.coverUrl,
    deezerAlbumId: null,
    inLibrary: false,
  };
}

type ExtraSongSource = {
  key: string;
  label: string;
  fallback?: boolean;
  enabled: () => boolean;
  search: (text: string, signal: AbortSignal | undefined) => Promise<ExtraSong[]>;
};

// A service that can name songs the catalogue lacks. Each one is off until its own setting
// is on, and one failing never changes what the others or the catalogue return.
const extraSongSources: ExtraSongSource[] = [
  {
    key: "tidal",
    label: "Tidal",
    enabled: tidalSongSearchEnabled,
    search: async (text, signal) =>
      (await searchTidalSongs(text, { signal })).map((song) => ({
        item: toTidalSong(song),
        popularity: song.popularity,
      })),
  },
  {
    key: "musicbrainz",
    label: "MusicBrainz",
    fallback: true,
    enabled: () => dbOps.getSettings().integrations.general?.searchMusicBrainzSongs === true,
    search: async (text, signal) =>
      (await searchMusicBrainzRecordings(text, { signal })).map((item) => ({
        item,
        popularity: 0,
      })),
  },
  {
    key: "youtube",
    label: "YouTube",
    enabled: () => dbOps.getSettings().integrations.general?.searchYoutubeSongs === true,
    search: async (text) =>
      (await searchYoutubeSongs(text)).map((item) => ({ item, popularity: 0 })),
  },
];

export const enabledExtraSongSources = () => extraSongSources.filter((source) => source.enabled());

type ExtraAnswer = { songs: ExtraSong[]; failed: boolean };

// Never rejects and never waits on the catalogue: a failure only means fewer songs.
async function searchExtraSongs(
  sources: ExtraSongSource[],
  text: string,
  signal: AbortSignal | undefined,
): Promise<ExtraAnswer> {
  const answers = await Promise.all(
    sources.map(async (source) => {
      try {
        return { songs: await source.search(text, signal), failed: false };
      } catch (error) {
        logger.info("search", `${source.label} song search failed`, {
          reason: safeLogDiagnostic(error),
        });
        return { songs: [], failed: true };
      }
    }),
  );
  return {
    songs: answers.flatMap((answer) => answer.songs),
    failed: answers.some((answer) => answer.failed),
  };
}

function catalogueHasSong(text: string, tracks: { title?: unknown; artistName?: unknown }[]) {
  const query = parseSearchQuery(text);
  return Boolean(
    query && tracks.some((track) => bestMatch(query, ...albumSearchTexts(track)) >= MATCH.words),
  );
}

// Starts at once and answers when given the catalogue's songs. Sources marked `fallback` only
// run when none of those matches the whole query.
export function startExtraSongSearch(
  sources: ExtraSongSource[],
  text: string,
  signal: AbortSignal | undefined,
) {
  const early = sources.filter((source) => !source.fallback);
  const late = sources.filter((source) => source.fallback);
  const pending = early.length ? searchExtraSongs(early, text, signal) : null;
  return async (
    catalogueTracks: { title?: unknown; artistName?: unknown }[],
  ): Promise<ExtraAnswer> => {
    const fallback =
      late.length > 0 && !catalogueHasSong(text, catalogueTracks)
        ? await searchExtraSongs(late, text, signal)
        : null;
    const first = pending ? await pending : { songs: [], failed: false };
    const gathered = [...first.songs, ...(fallback?.songs ?? [])];
    const popularityByKey = new Map(gathered.map(({ item, popularity }) => [item.key, popularity]));
    return {
      songs: pairRecordingsWithVideos(gathered.map(({ item }) => item)).map((item) => ({
        item,
        popularity: popularityByKey.get(item.key) ?? 0,
      })),
      failed: first.failed || Boolean(fallback?.failed),
    };
  };
}
