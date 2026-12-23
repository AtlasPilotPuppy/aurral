import { getApiErrorMessage, readApiError } from "../../../utils/api/errors.ts";
import { normalizeNameKey, reserveUniqueName } from "../../../utils/staticPlaylists.ts";

export const SPOTIFY_AUTH_REQUIRED_CODE = "SPOTIFY_AUTH_REQUIRED";

export type BatchPlaylist = { id: string; name: string };
export type BatchStop = "auth" | "rate-limit" | "cancelled";
export type BatchProgress = { index: number; total: number; name: string };
export type BatchOutcome =
  | { status: "imported"; playlist: BatchPlaylist; name: string }
  | { status: "already-imported"; playlist: BatchPlaylist }
  | { status: "failed"; playlist: BatchPlaylist; message: string };
export type BatchResult = {
  outcomes: BatchOutcome[];
  remaining: BatchPlaylist[];
  stopped: BatchStop | null;
};

function stopReason(error: unknown): BatchStop | null {
  const { status, body } = readApiError(error);
  if (body?.code === SPOTIFY_AUTH_REQUIRED_CODE) return "auth";
  return status === 429 ? "rate-limit" : null;
}

export async function runSpotifyBatchImport({
  playlists,
  reservedNames,
  importOne,
  onProgress,
  signal,
}: {
  playlists: readonly BatchPlaylist[];
  reservedNames: ReadonlySet<string>;
  importOne: (playlist: BatchPlaylist, name: string) => Promise<{ alreadyAdded: boolean }>;
  onProgress?: (progress: BatchProgress) => void;
  signal?: AbortSignal;
}): Promise<BatchResult> {
  const reserved = new Set(reservedNames);
  const outcomes: BatchOutcome[] = [];
  for (const [position, playlist] of playlists.entries()) {
    if (signal?.aborted)
      return { outcomes, remaining: playlists.slice(position), stopped: "cancelled" };
    onProgress?.({ index: position + 1, total: playlists.length, name: playlist.name });
    const name = reserveUniqueName(reserved, playlist.name);
    try {
      const { alreadyAdded } = await importOne(playlist, name);
      if (alreadyAdded) {
        reserved.delete(normalizeNameKey(name));
        outcomes.push({ status: "already-imported", playlist });
      } else {
        outcomes.push({ status: "imported", playlist, name });
      }
    } catch (error) {
      reserved.delete(normalizeNameKey(name));
      const stopped = stopReason(error);
      if (stopped) return { outcomes, remaining: playlists.slice(position), stopped };
      outcomes.push({
        status: "failed",
        playlist,
        message: getApiErrorMessage(error, "Import failed"),
      });
    }
  }
  return { outcomes, remaining: [], stopped: null };
}

export function summarizeBatch({ outcomes, remaining }: BatchResult) {
  const count = (status: BatchOutcome["status"]) =>
    outcomes.filter((outcome) => outcome.status === status).length;
  const failed = count("failed");
  const already = count("already-imported");
  return {
    failed: failed > 0 || remaining.length > 0,
    message: [
      `Imported ${count("imported")} of ${outcomes.length + remaining.length}`,
      already > 0 ? `${already} already imported` : null,
      failed > 0 ? `${failed} failed` : null,
      remaining.length > 0 ? `${remaining.length} not started` : null,
    ]
      .filter(Boolean)
      .join(", "),
  };
}

export function describeSelection(playlists: readonly { trackCount?: number | null }[]) {
  const tracks = playlists.reduce((sum, { trackCount }) => sum + (trackCount ?? 0), 0);
  return `${playlists.length} ${playlists.length === 1 ? "playlist" : "playlists"}, about ${tracks.toLocaleString()} ${tracks === 1 ? "track" : "tracks"}`;
}
