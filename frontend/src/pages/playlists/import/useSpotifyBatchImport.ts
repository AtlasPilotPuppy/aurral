import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { getApiErrorMessage } from "../../../utils/api/errors.ts";
import { normalizeNameKey } from "../../../utils/staticPlaylists.ts";
import { useImportClaims } from "../../usePlaylistShelf.ts";
import {
  runSpotifyBatchImport,
  summarizeBatch,
  type BatchPlaylist,
  type BatchProgress,
  type BatchResult,
} from "./spotifyBatchImport.ts";

const SPOTIFY_PROVIDER = "spotify-playlist";

type Selectable = { id: string };

const without = (ids: ReadonlySet<string>, removed: ReadonlySet<string>) =>
  new Set([...ids].filter((id) => !removed.has(id)));

function settleOutcomes(outcome: BatchResult, synced: boolean) {
  const settled = new Set<string>();
  const mirrored = new Set<string>();
  const names: string[] = [];
  for (const item of outcome.outcomes) {
    if (item.status === "failed") continue;
    settled.add(item.playlist.id);
    if (item.status === "already-imported" || synced) mirrored.add(item.playlist.id);
    if (item.status === "imported") names.push(normalizeNameKey(item.name));
  }
  return { settled, mirrored, names };
}

export function useSpotifyBatchImport({
  reservedNames,
  importOne,
  showError,
  showSuccess,
  onImported,
  onClose,
  onAuthRequired,
}: {
  reservedNames: ReadonlySet<string>;
  importOne: (playlist: BatchPlaylist, name: string) => Promise<{ alreadyAdded: boolean }>;
  showError?: (message: string) => void;
  showSuccess?: (message: string) => void;
  onImported?: () => void;
  onClose: () => void;
  onAuthRequired: () => void;
}) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [mirroredIds, setMirroredIds] = useState<ReadonlySet<string>>(new Set());
  const [progress, setProgress] = useState<BatchProgress | null>(null);
  const [result, setResult] = useState<BatchResult | null>(null);
  const abort = useRef<AbortController | null>(null);
  const usedNames = useRef(new Set<string>());
  const claimOf = useImportClaims();

  useEffect(() => () => abort.current?.abort(), []);

  const finish = (outcome: BatchResult, synced: boolean) => {
    const { settled, mirrored, names } = settleOutcomes(outcome, synced);
    for (const name of names) usedNames.current.add(name);
    setProgress(null);
    setResult(outcome);
    setMirroredIds((current) => new Set([...current, ...mirrored]));
    setSelectedIds((current) => without(current, settled));
    const summary = summarizeBatch(outcome);
    if (summary.failed) showError?.(summary.message);
    else showSuccess?.(summary.message);
    if (settled.size > 0) onImported?.();
    if (outcome.stopped === "auth") onAuthRequired();
    else if (!summary.failed) onClose();
  };

  const mutation = useMutation({
    mutationFn: ({ playlists }: { playlists: BatchPlaylist[]; synced: boolean }) => {
      const controller = new AbortController();
      abort.current = controller;
      return runSpotifyBatchImport({
        playlists,
        reservedNames: new Set([...reservedNames, ...usedNames.current]),
        signal: controller.signal,
        onProgress: setProgress,
        importOne,
      });
    },
    onSuccess: (outcome, { synced }) => finish(outcome, synced),
    onError: (error) => {
      setProgress(null);
      showError?.(getApiErrorMessage(error, "Failed to import Spotify playlists"));
    },
  });

  const isMirrored = (id: string) => mirroredIds.has(id) || Boolean(claimOf(SPOTIFY_PROVIDER, id));

  return {
    selectedIds,
    progress,
    result,
    pending: mutation.isPending,
    isMirrored,
    pick: <Playlist extends Selectable>(playlists: readonly Playlist[]) =>
      playlists.filter(({ id }) => selectedIds.has(id) && !isMirrored(id)),
    toggle: (id: string) =>
      setSelectedIds((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    toggleAll: (visible: readonly Selectable[]) =>
      setSelectedIds((current) => {
        const available = visible.filter(({ id }) => !isMirrored(id));
        const everySelected = available.every(({ id }) => current.has(id));
        return everySelected
          ? without(current, new Set(available.map(({ id }) => id)))
          : new Set([...current, ...available.map(({ id }) => id)]);
      }),
    start: (playlists: BatchPlaylist[], synced: boolean) => {
      setResult(null);
      mutation.mutate({ playlists, synced });
    },
    clearResult: () => setResult(null),
    clear: () => {
      setSelectedIds(new Set());
      setResult(null);
    },
  };
}
