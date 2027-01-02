import { searchWords } from "../../../lib/searchText.ts";
import type { TrackSearchResult } from "../unifiedSearchService.ts";
import { wordCoverage } from "./songQuery.ts";

// Two uploads of one performance differ by seconds of applause or fade.
const PAIR_LENGTH_GAP_MS = 12000;
const MIN_TITLE_COVERAGE = 0.8;
const CREDIT_FILLER = new Set(["and", "the", "feat", "with"]);
const LIVE_WORDS = new Set(["live", "concert", "tribute", "festival", "session"]);

const isRecording = (song: TrackSearchResult) => song.source === "musicbrainz";
const isVideo = (song: TrackSearchResult) => song.source === "youtube";

function titleMatches(recording: TrackSearchResult, video: TrackSearchResult) {
  const titleWords = searchWords(recording.title).filter((word) => word !== "live");
  return wordCoverage(titleWords, video.title) >= MIN_TITLE_COVERAGE;
}

function creditWords(recording: TrackSearchResult) {
  return searchWords(recording.artistName).filter(
    (word) => word.length >= 3 && !CREDIT_FILLER.has(word),
  );
}

// With a length to compare, one credited name on the upload is enough. Without one, the title
// and the credit are all there is to go on: every credited name must appear, and a live
// recording needs an upload that says it is live.
function pairsWithoutLength(recording: TrackSearchResult, video: TrackSearchResult) {
  const uploaded = new Set(searchWords(`${video.title} ${video.artistName}`));
  const words = creditWords(recording);
  if (words.length === 0 || !words.every((word) => uploaded.has(word))) return false;
  const live = searchWords(recording.title).includes("live");
  return !live || searchWords(video.title).some((word) => LIVE_WORDS.has(word));
}

// A gap of 0 or more when they pair, null when they do not. A recording without a length pairs
// at the lowest priority (Infinity), after every pair that a length confirmed.
function pairGap(recording: TrackSearchResult, video: TrackSearchResult) {
  if (!titleMatches(recording, video)) return null;
  if (recording.durationMs == null) return pairsWithoutLength(recording, video) ? Infinity : null;
  if (video.durationMs == null) return null;
  const gap = Math.abs(recording.durationMs - video.durationMs);
  if (gap > PAIR_LENGTH_GAP_MS) return null;
  const named = creditWords(recording).some((word) =>
    searchWords(`${video.title} ${video.artistName}`).includes(word),
  );
  return named ? gap : null;
}

function byGap(left: { gap: number }, right: { gap: number }) {
  if (left.gap === right.gap) return 0;
  return left.gap < right.gap ? -1 : 1;
}

// A MusicBrainz recording names the performance; a YouTube upload with its title and credit
// (and its length, when MusicBrainz has one) is the file. The recording takes the video's id,
// and its length when it had none, and the upload row is dropped. Uploads are taken in the
// order the search ranked them.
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
    .toSorted(byGap);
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
    if (!video?.sourceVideoId) return [song];
    return [
      {
        ...song,
        sourceVideoId: video.sourceVideoId,
        durationMs: song.durationMs ?? video.durationMs,
      },
    ];
  });
}
