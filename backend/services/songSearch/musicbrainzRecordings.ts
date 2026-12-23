import * as v from "valibot";
import { artistCreditSchema, musicbrainzGet } from "../apiClients/musicbrainzHttp.ts";
import { readMany } from "../integrationData.ts";
import { searchWords } from "../../../lib/searchText.ts";
import type { TrackSearchResult } from "../unifiedSearchService.ts";
import { parseSongQuery, wordCoverage, type SongQuery } from "./songQuery.ts";

const RESULT_LIMIT = 10;
const MIN_COVERAGE = 0.8;
const NEAR_BEST = 0.25;

const recordingSearchSchema = v.looseObject({ recordings: v.array(v.unknown()) });
const recordingSchema = v.looseObject({
  id: v.string(),
  title: v.string(),
  length: v.nullish(v.number()),
  disambiguation: v.optional(v.string()),
  "first-release-date": v.optional(v.string()),
  "artist-credit": artistCreditSchema,
});

type Recording = v.InferOutput<typeof recordingSchema>;
type Credit = NonNullable<Recording["artist-credit"]>[number];

export function recordingQuery({ terms, live }: SongQuery) {
  const group = terms.join(" ");
  const base = `recording:(${group}) AND artist:(${group})`;
  return live ? `${base} AND (disambiguation:live OR recording:live)` : base;
}

const creditName = (credit: Credit) => credit.name || credit.artist?.name || "";

function creditText(credits: Credit[]) {
  return credits
    .map((credit, index) =>
      index === credits.length - 1
        ? creditName(credit)
        : `${creditName(credit)}${credit.joinphrase ?? ", "}`,
    )
    .join("")
    .trim();
}

const isLiveRecording = (recording: Recording) =>
  /^live\b/iu.test(recording.disambiguation ?? "") || searchWords(recording.title).includes("live");

function scoreRecording(query: SongQuery, recording: Recording) {
  const credits = recording["artist-credit"] ?? [];
  const names = credits.map(creditName);
  const covered = wordCoverage(query.words, recording.title, ...names);
  if (covered < MIN_COVERAGE) return null;
  const extraTitleWords = searchWords(recording.title).filter(
    (word) => word !== "live" && !query.words.includes(word),
  ).length;
  const liveBonus = isLiveRecording(recording) === query.live ? 0.2 : 0;
  return covered + liveBonus - 0.1 * extraTitleWords;
}

export function toRecordingSong(recording: Recording): TrackSearchResult | null {
  const credits = recording["artist-credit"] ?? [];
  const artistName = creditText(credits);
  if (!artistName) return null;
  const live = isLiveRecording(recording);
  const labelled = live && !searchWords(recording.title).includes("live");
  const year = (recording["first-release-date"] ?? "").slice(0, 4);
  return {
    type: "track",
    source: "musicbrainz",
    id: `musicbrainz:${recording.id}`,
    key: `musicbrainz:${recording.id}`,
    title: labelled ? `${recording.title} (live)` : recording.title,
    artistName,
    albumTitle: null,
    albumMbid: null,
    libraryAlbumId: null,
    streamPath: null,
    trackMbid: recording.id,
    artistMbid: credits[0]?.artist?.id ?? null,
    releaseYear: /^\d{4}$/u.test(year) ? year : null,
    durationMs: recording.length ?? null,
    coverUrl: null,
    deezerAlbumId: null,
    inLibrary: false,
  };
}

export function rankRecordings(query: SongQuery, recordings: Recording[]) {
  const scored = recordings
    .flatMap((recording) => {
      const score = scoreRecording(query, recording);
      return score === null ? [] : [{ recording, score }];
    })
    .toSorted((left, right) => right.score - left.score);
  const best = scored[0]?.score ?? 0;
  return scored
    .filter(({ score }) => score >= best - NEAR_BEST)
    .flatMap(({ recording }) => {
      const song = toRecordingSong(recording);
      return song ? [song] : [];
    });
}

async function fetchRecordings(query: string, signal: AbortSignal | undefined) {
  const data = await musicbrainzGet(
    recordingSearchSchema,
    "/recording",
    { query, limit: RESULT_LIMIT },
    { signal },
  );
  return readMany(recordingSchema, data.recordings, {
    service: "MusicBrainz",
    endpoint: "/recording",
  });
}

export async function searchMusicBrainzRecordings(
  text: string,
  { signal }: { signal?: AbortSignal } = {},
) {
  const query = parseSongQuery(text);
  if (!query) return [];
  let recordings = await fetchRecordings(recordingQuery(query), signal);
  if (recordings.length === 0 && query.live) {
    recordings = await fetchRecordings(recordingQuery({ ...query, live: false }), signal);
  }
  return rankRecordings(query, recordings);
}
