import { ytdlpClient } from "../ytdlpClient.ts";
import { splitArtistTitleSegments } from "../trackMatching/candidateNormalizer.ts";
import { stripPromoDescriptors } from "../trackMatching/semanticPolicy.ts";
import { searchWords } from "../../../lib/searchText.ts";
import type { TrackSearchResult } from "../unifiedSearchService.ts";
import { parseSongQuery, wordCoverage, type SongQuery } from "./songQuery.ts";

const VIDEO_RESULTS = 6;
const SEARCH_TIMEOUT_MS = 8000;
const MIN_SECONDS = 60;
const MAX_SECONDS = 15 * 60;
const MIN_COVERAGE = 0.75;
const LIVE_STATUSES = new Set(["is_live", "was_live", "post_live", "is_upcoming"]);
const QUOTED = /["“„«「『]([^"”»」』]{2,})["”»」』]/u;
const ARTIST_NOISE =
  /\b(?:official|video|audio|hd|hq|4k|lyrics?|remaster(?:ed)?|live|\d{4}|and more|more)\b/giu;

type Video = Awaited<ReturnType<typeof ytdlpClient.search>>[number];

const cleanChannel = (channel: string) =>
  channel
    .replace(/\s*-\s*topic$/iu, "")
    .replace(/\s*vevo$/iu, "")
    .trim();

const tidy = (text: string) =>
  text
    .replace(/\*[^*]*\*/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[\s\-–—,:&]+|[\s\-–—,:&]+$/gu, "")
    .trim();

function fromQuotedTitle(cleaned: string, channel: string) {
  const quoted = QUOTED.exec(cleaned);
  if (!quoted?.[1]) return null;
  const rest = tidy(cleaned.replace(quoted[0], " ").replace(ARTIST_NOISE, " "));
  return { title: tidy(quoted[1]), artist: rest || cleanChannel(channel) };
}

function fromSegments(cleaned: string, words: string[]) {
  const segments = splitArtistTitleSegments(cleaned);
  const [first, ...others] = segments ?? [];
  if (!first || others.length === 0) return null;
  const second = others.join(" - ");
  const firstLooksLikeTitle = wordCoverage(words, first) > wordCoverage(words, second) + 0.3;
  return firstLooksLikeTitle
    ? { title: tidy(first), artist: tidy(second) }
    : { title: tidy(second), artist: tidy(first) };
}

export function readVideoTitle(raw: string, channel: string, words: string[]) {
  const head = raw.split(/\s+\|\s+/u)[0] ?? raw;
  const cleaned = tidy(stripPromoDescriptors(head));
  const parsed = fromQuotedTitle(cleaned, channel) ??
    fromSegments(cleaned, words) ?? { title: cleaned, artist: cleanChannel(channel) };
  const titleHasLive = searchWords(parsed.title).includes("live");
  const rawHasLive = searchWords(raw).includes("live");
  return {
    artist: tidy(parsed.artist.replace(/\blive\b/giu, " ")) || cleanChannel(channel),
    title: rawHasLive && !titleHasLive ? `${parsed.title} (live)` : parsed.title,
  };
}

function acceptVideo(query: SongQuery, video: Video) {
  const seconds = video.durationSec;
  if (seconds === null || seconds < MIN_SECONDS || seconds > MAX_SECONDS) return false;
  if (LIVE_STATUSES.has(video.liveStatus)) return false;
  return wordCoverage(query.words, video.title, video.channel) >= MIN_COVERAGE;
}

export function toVideoSong(query: SongQuery, video: Video): TrackSearchResult | null {
  if (!acceptVideo(query, video) || video.durationSec === null) return null;
  const { artist, title } = readVideoTitle(video.title, video.channel, query.words);
  if (!artist || !title) return null;
  return {
    type: "track",
    source: "youtube",
    id: `youtube:${video.id}`,
    key: `youtube:${video.id}`,
    title,
    artistName: artist,
    albumTitle: null,
    albumMbid: null,
    libraryAlbumId: null,
    streamPath: null,
    trackMbid: null,
    artistMbid: null,
    sourceVideoId: video.id,
    durationMs: Math.round(video.durationSec * 1000),
    coverUrl: null,
    deezerAlbumId: null,
    inLibrary: false,
  };
}

export async function searchYoutubeSongs(text: string) {
  const query = parseSongQuery(text);
  if (!query) return [];
  const videos = await ytdlpClient.search(text, {
    limit: VIDEO_RESULTS,
    timeoutMs: SEARCH_TIMEOUT_MS,
  });
  return videos.flatMap((video) => {
    const song = toVideoSong(query, video);
    return song ? [song] : [];
  });
}
