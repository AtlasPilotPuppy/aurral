import { albumSearchTexts, bestMatch, searchKey, type SearchQuery } from "./searchText.ts";
import type { TrackSearchResult } from "./catalogSearch.ts";

// The same song on two services differs by a second or two, never by more.
const SAME_SONG_LENGTH_MS = 4000;

export type ExtraSong = { item: TrackSearchResult; popularity: number };

const songKey = (song: TrackSearchResult) =>
  `${searchKey(song.artistName)}|${searchKey(song.title)}`;

function isNewSong(known: Map<string, (number | null | undefined)[]>, song: TrackSearchResult) {
  const key = songKey(song);
  const lengths = known.get(key) ?? [];
  known.set(key, [...lengths, song.durationMs]);
  return !lengths.some(
    (length) =>
      length == null ||
      song.durationMs == null ||
      Math.abs(length - song.durationMs) <= SAME_SONG_LENGTH_MS,
  );
}

// Songs other services name that the catalogue lacks, after the catalogue's own.
export function addExtraSongs<Song extends ExtraSong & { quality: number }>(
  query: SearchQuery,
  songs: Song[],
  extraSongs: ExtraSong[],
) {
  const known = new Map<string, (number | null | undefined)[]>();
  for (const { item } of songs) isNewSong(known, item);
  const added = extraSongs
    .filter(({ item }) => isNewSong(known, item))
    .map(({ item, popularity }) => ({
      item,
      quality: bestMatch(query, ...albumSearchTexts(item)),
      popularity,
    }))
    .toSorted((left, right) => right.quality - left.quality);
  return [...songs, ...added];
}
