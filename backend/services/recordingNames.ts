import * as v from "valibot";
import createCache from "./apiClients/simpleCache.ts";
import { musicbrainzGet } from "./apiClients/musicbrainzHttp.ts";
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

type Recording = v.InferOutput<typeof recordingSchema> | null;

const RECORDING_TTL_SECONDS = 24 * 60 * 60;
// One attempt asks several times, so a failed lookup is not repeated at once.
const FAILED_TTL_SECONDS = 60;
const recordings = createCache<Promise<Recording>>(RECORDING_TTL_SECONDS, 500);

function recordingOf(mbid: string) {
  let loading = recordings.get(mbid);
  if (!loading) {
    loading = musicbrainzGet(recordingSchema, `/recording/${encodeURIComponent(mbid)}`, {}).catch(
      () => {
        recordings.set(mbid, Promise.resolve(null), FAILED_TTL_SECONDS);
        return null;
      },
    );
    recordings.set(mbid, loading);
  }
  return loading;
}

const needsLatinTitle = (request: NamedRequest) =>
  hasNonLatinLetter(request.trackName) &&
  !request.titleAliases?.some((title) => !hasNonLatinLetter(title));

// An album with no edition in Latin script can still have its recording named
// in it, so a source is given that name too.
export async function withRecordingName<Request extends NamedRequest>(
  request: Request,
): Promise<Request & { titleAliases?: string[] }> {
  if (!request.trackMbid || !needsLatinTitle(request)) return request;
  const recording = await recordingOf(request.trackMbid);
  if (!recording?.title || hasNonLatinLetter(recording.title)) return request;
  return {
    ...request,
    titleAliases: [...(request.titleAliases ?? []), recording.title],
    durationMs: request.durationMs ?? recording.length ?? null,
  };
}
