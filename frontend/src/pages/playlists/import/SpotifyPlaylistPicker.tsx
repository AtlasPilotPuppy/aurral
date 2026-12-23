import { AlertCircle, ChevronRight } from "../../../components/icons";
import { DotLoader } from "../../../components/DotLoader";
import StatePanel from "../../../components/StatePanel";
import { SettingsGroup, SettingsNote } from "../../Settings/SettingsLayout.tsx";
import type { ApiError } from "../../../utils/api/core.ts";
import { getApiErrorMessage } from "../../../utils/api/errors.ts";
import { formatTrackTotal } from "../playlistPageUtils.ts";
import {
  summarizeBatch,
  type BatchProgress,
  type BatchResult,
  type BatchStop,
} from "./spotifyBatchImport.ts";

export type PickerPlaylist = {
  id: string;
  name: string;
  trackCount?: number | null;
  spotifyOwned?: boolean;
  imported: boolean;
};

const rowMeta = ({ imported, spotifyOwned, trackCount }: PickerPlaylist) =>
  imported
    ? "Already imported"
    : [
        spotifyOwned ? "Made by Spotify" : null,
        trackCount != null ? formatTrackTotal(trackCount) : "Playlist",
      ]
        .filter(Boolean)
        .join(" · ");

type PickerProps = {
  playlists: readonly PickerPlaylist[];
  selected: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  onPreview: (playlist: PickerPlaylist) => void;
};

function SpotifyPlaylistPicker({
  playlists,
  selected,
  disabled,
  onToggle,
  onToggleAll,
  onPreview,
}: PickerProps) {
  const available = playlists.filter(({ imported }) => !imported);
  const picked = available.filter(({ id }) => selected.has(id)).length;
  return (
    <>
      <label className="settings-service">
        <input
          type="checkbox"
          className="artist-checkbox"
          checked={available.length > 0 && picked === available.length}
          ref={(input) => {
            if (input) input.indeterminate = picked > 0 && picked < available.length;
          }}
          onChange={onToggleAll}
          disabled={disabled || available.length === 0}
        />
        <span className="settings-service__name">Select all</span>
        <span className="settings-service__status settings-service__status--muted">
          {available.length} to import
        </span>
      </label>
      {playlists.map((playlist) => (
        <div key={playlist.id} className="playlist-import__pick">
          <label className="playlist-import__check">
            <input
              type="checkbox"
              className="artist-checkbox"
              aria-label={`Select ${playlist.name}`}
              checked={!playlist.imported && selected.has(playlist.id)}
              onChange={() => onToggle(playlist.id)}
              disabled={disabled || playlist.imported}
            />
          </label>
          <button
            type="button"
            className="settings-service"
            onClick={() => onPreview(playlist)}
            disabled={disabled}
          >
            <span className="settings-service__name">{playlist.name}</span>
            <span className="settings-service__status settings-service__status--muted">
              {rowMeta(playlist)}
            </span>
            <ChevronRight className="settings-service__chevron" aria-hidden="true" />
          </button>
        </div>
      ))}
    </>
  );
}

export function SpotifyPlaylistsBody({
  listLoading,
  error,
  retrying,
  totalCount,
  onRetry,
  ...picker
}: PickerProps & {
  listLoading: boolean;
  error: ApiError | null;
  retrying: boolean;
  totalCount: number;
  onRetry: () => void;
}) {
  if (listLoading && totalCount === 0) {
    return (
      <p className="settings-loading">
        <DotLoader size="sm" label={null} />
        Loading playlists…
      </p>
    );
  }
  if (error && totalCount === 0) {
    return (
      <StatePanel
        icon={<AlertCircle />}
        role="alert"
        title="Couldn't load your Spotify playlists"
        message={getApiErrorMessage(error, "Spotify didn't answer. Try again.")}
        onRetry={onRetry}
        retrying={retrying}
      />
    );
  }
  if (picker.playlists.length === 0) return <SettingsNote>No playlists found</SettingsNote>;
  return <SpotifyPlaylistPicker {...picker} />;
}

const STOP_HINTS: Record<BatchStop, string> = {
  "rate-limit": ". Spotify is limiting requests. Wait a few minutes, then resume.",
  auth: ". Connect Spotify again, then resume.",
  cancelled: "",
};

export function SpotifyBatchNotice({
  source,
  previewing,
  progress,
  result,
}: {
  source: string;
  previewing: boolean;
  progress: BatchProgress | null;
  result: BatchResult | null;
}) {
  if (source !== "spotify" || previewing) return null;
  if (progress) {
    return (
      <SettingsGroup>
        <p className="settings-loading" role="status">
          <DotLoader size="sm" label={null} />
          Importing {progress.index} of {progress.total}: {progress.name}
        </p>
      </SettingsGroup>
    );
  }
  if (!result) return null;
  const failures = result.outcomes.flatMap((outcome) =>
    outcome.status === "failed" ? [outcome] : [],
  );
  if (!result.stopped && failures.length === 0) return null;
  return (
    <SettingsGroup>
      <SettingsNote tone={result.stopped ? "warning" : "error"}>
        {summarizeBatch(result).message}
        {result.stopped ? STOP_HINTS[result.stopped] : ""}
      </SettingsNote>
      {failures.map(({ playlist, message }) => (
        <SettingsNote key={playlist.id} tone="error">
          {playlist.name}: {message}
        </SettingsNote>
      ))}
    </SettingsGroup>
  );
}

export function SpotifyBatchActionButton({
  count,
  resume,
  importing,
  onClick,
}: {
  count: number;
  resume: boolean;
  importing: boolean;
  onClick: () => void;
}) {
  if (count === 0 && !importing) return null;
  return (
    <button
      type="button"
      className="btn btn-primary btn-sm"
      onClick={onClick}
      disabled={importing || count === 0}
    >
      {importing ? <DotLoader size="sm" label={null} /> : null}
      {resume ? "Resume" : "Import"} {count} {count === 1 ? "playlist" : "playlists"}
    </button>
  );
}
