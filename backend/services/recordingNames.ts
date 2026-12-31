import * as v from "valibot";
import { HttpError } from "../../lib/http.ts";
import { dbOps } from "../db/helpers/index.ts";
import createCache from "./apiClients/simpleCache.ts";
import { musicbrainzGet } from "./apiClients/musicbrainzHttp.ts";
import { MAX_RELEASE_WAITS } from "./releaseResolver.ts";
import { hasNonLatinLetter } from "./trackMatching/titleText.ts";

type NamedRequest = {
  trackName?: string | null;
  trackMbid?: string | null;
  durationMs: number | null;
  titleAliases?: string[];
};

const recordingSchema = v.looseObject({
  title: v.optional(v.string()),
  length: v.nullish(v.number()),
});

type Recording = v.InferOutput<typeof recordingSchema> | null | typeof BUSY;

const BUSY = Symbol("busy");
// MusicBrainz refuses some requests whenever it is loaded as a whole, mostly
// for seconds at a time.
const RETRY_DELAYS_MS = [4000, 8000, 16000];
const SAVED_MS = 30 * 24 * 60 * 60 * 1000;
const RECORDING_TTL_SECONDS = 24 * 60 * 60;
// One attempt asks several times, so a failed lookup is not repeated at once.
const FAILED_TTL_SECONDS = 60;
const recordings = createCache<Promise<Recording>>(RECORDING_TTL_SECONDS, 500);

export class RecordingNameUnavailableError extends Error {
  constructor() {
    super("MusicBrainz is too busy to give this track's name");
  }
}

// A search waits for a name as long as an album download waits for its release.
export const mayWaitForRecordingName = (payload: { phase?: string; recordingWaits?: unknown }) =>
  payload.phase === "search" && (Number(payload.recordingWaits) || 0) < MAX_RELEASE_WAITS;

const isBusy = (error: unknown) =>
  error instanceof HttpError &&
  (!error.response || [429, 502, 503, 504].includes(error.response.status));

const savedKey = (mbid: string) => `recording-name:${mbid}`;

async function askFor(mbid: string): Promise<Recording> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await musicbrainzGet(recordingSchema, `/recording/${encodeURIComponent(mbid)}`, {});
    } catch (error) {
      if (!isBusy(error)) return null;
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined) return BUSY;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function loadRecording(mbid: string): Promise<Recording> {
  const saved = v.safeParse(
    recordingSchema,
    (await dbOps.getMetadataResponseAsync(savedKey(mbid)))?.value,
  );
  if (saved.success) return saved.output;
  const recording = await askFor(mbid);
  if (recording === null || recording === BUSY) {
    recordings.set(mbid, Promise.resolve(recording), FAILED_TTL_SECONDS);
    return recording;
  }
  const until = Date.now() + SAVED_MS;
  await dbOps.setMetadataResponseAsync(savedKey(mbid), {
    value: { title: recording.title, length: recording.length },
    freshUntil: until,
    staleUntil: until,
  });
  return recording;
}

function recordingOf(mbid: string) {
  let loading = recordings.get(mbid);
  if (!loading) {
    loading = loadRecording(mbid);
    recordings.set(mbid, loading);
  }
  return loading;
}

function answered(recording: Recording, holdWhenBusy: boolean) {
  if (recording !== BUSY) return recording;
  if (holdWhenBusy) throw new RecordingNameUnavailableError();
  return null;
}

const needsLatinTitle = (request: NamedRequest) =>
  hasNonLatinLetter(request.trackName) &&
  !request.titleAliases?.some((title) => !hasNonLatinLetter(title));

// An album with no edition in Latin script can still have its recording named
// in it, so a source is given that name too.
export async function withRecordingName<Request extends NamedRequest>(
  request: Request,
  { holdWhenBusy = false } = {},
): Promise<Request & { titleAliases?: string[] }> {
  if (!request.trackMbid || !needsLatinTitle(request)) return request;
  const recording = answered(await recordingOf(request.trackMbid), holdWhenBusy);
  if (!recording?.title || hasNonLatinLetter(recording.title)) return request;
  return {
    ...request,
    titleAliases: [...(request.titleAliases ?? []), recording.title],
    durationMs: request.durationMs ?? recording.length ?? null,
  };
}
