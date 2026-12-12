import type { ConnectTrack } from "../../../lib/playerConnect.ts";
import { asAppError } from "../../../lib/errors.ts";
import { logger } from "../logger.ts";
import { recordPlayEvent, sendNowPlaying } from "../playEventService.ts";
import type { PlayRecorder } from "./speakerTypes.ts";

const fields = (track: ConnectTrack) => ({
  trackId: track.id,
  title: track.title,
  artist: track.artist,
  album: track.album,
  albumId: track.libraryAlbumId,
  artistMbid: track.artistMbid,
  albumMbid: track.albumMbid,
  trackMbid: track.trackMbid,
  durationMs: track.durationMs,
});

const failed = (what: string, error: unknown) =>
  logger.warn("speakers", `Could not record ${what} from a speaker`, {
    error: asAppError(error)?.message,
  });

export const playEventRecorder: PlayRecorder = {
  nowPlaying(userId, track) {
    try {
      sendNowPlaying(userId, { ...fields(track), streamPath: track.src }).catch((error: unknown) =>
        failed("now playing", error),
      );
    } catch (error) {
      failed("now playing", error);
    }
  },
  played(userId, track) {
    try {
      recordPlayEvent(userId, { ...fields(track), playedAt: Date.now(), source: "speaker" });
    } catch (error) {
      failed("a play", error);
    }
  },
};
