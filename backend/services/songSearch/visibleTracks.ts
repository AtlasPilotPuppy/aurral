import type { TrackSearchResult } from "../unifiedSearchService.ts";

const ROWS_PER_SOURCE = 2;
const EXTRA_SOURCES = new Set<TrackSearchResult["source"]>([
  "tidal",
  "deezer",
  "musicbrainz",
  "youtube",
]);

// The catalogue answers first and can fill a whole bucket. Each extra service that found
// songs still gets its first rows into the list (half the list at most), in the original order.
export function visibleTracks(tracks: TrackSearchResult[], limit: number) {
  const extras = tracks.filter((track) => EXTRA_SOURCES.has(track.source));
  if (extras.length === 0) return tracks.slice(0, limit);
  const budget = Math.floor(limit / 2);
  const guaranteed = [...new Set(extras.map((track) => track.source))]
    .flatMap((source) =>
      extras.filter((track) => track.source === source).slice(0, ROWS_PER_SOURCE),
    )
    .slice(0, budget);
  const kept = new Set(guaranteed);
  const rest = tracks.filter((track) => !kept.has(track)).slice(0, limit - guaranteed.length);
  const shown = new Set([...guaranteed, ...rest]);
  return tracks.filter((track) => shown.has(track));
}
