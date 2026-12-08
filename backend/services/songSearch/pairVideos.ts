import { searchWords } from "../searchText.ts";
import type { TrackSearchResult } from "../unifiedSearchService.ts";
import { wordCoverage } from "./songQuery.ts";

// Two uploads of one performance differ by seconds of applause or fade.
const PAIR_LENGTH_GAP_MS = 12000;
const MIN_TITLE_COVERAGE = 0.8;

const isRecording = (song: TrackSearchResult) => song.source === "musicbrainz";
const isVideo = (song: TrackSearchResult) => song.source === "youtube";

function pairGap(recording: TrackSearchResult, video: TrackSearchResult) {
  if (recording.durationMs == null || video.durationMs == null) return null;
  const gap = Math.abs(recording.durationMs - video.durationMs);
  if (gap > PAIR_LENGTH_GAP_MS) return null;
  const titleWords = searchWords(recording.title).filter((word) => word !== "live");
  if (wordCoverage(titleWords, video.title) < MIN_TITLE_COVERAGE) return null;
  const artistWords = searchWords(recording.artistName).filter((word) => word.length >= 3);
  const named = artistWords.some((word) =>
    searchWords(`${video.title} ${video.artistName}`).includes(word),
  );
  return named ? gap : null;
}

// A MusicBrainz recording names the performance; a YouTube upload of the same length and
// title is the file. The recording takes the video's id and the upload row is dropped.
export function pairRecordingsWithVideos(songs: TrackSearchResult[]) {
  const recordings = songs.filter(isRecording);
  const videos = songs.filter(isVideo);
  const pairs = recordings
    .flatMap((recording) =>
      videos.flatMap((video) => {
        const gap = pairGap(recording, video);
        return gap === null ? [] : [{ recording, video, gap }];
      }),
    )
    .toSorted((left, right) => left.gap - right.gap);
  const pinned = new Map<TrackSearchResult, TrackSearchResult>();
  const used = new Set<TrackSearchResult>();
  for (const { recording, video } of pairs) {
    if (pinned.has(recording) || used.has(video)) continue;
    pinned.set(recording, video);
    used.add(video);
  }
  return songs.flatMap((song) => {
    if (used.has(song)) return [];
    const video = pinned.get(song);
    return [video?.youtubeId ? { ...song, youtubeId: video.youtubeId } : song];
  });
}
