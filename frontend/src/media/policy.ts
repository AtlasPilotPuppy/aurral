import { mediaKindOfSource } from "../../../lib/media/paths.ts";

type Item = { src?: string | null } | null | undefined;

export const isLiveStation = (item: Item) => mediaKindOfSource(item?.src) === "station";

// Favorites and saving act on songs, so a station is offered to them as nothing.
export const asLibraryCandidate = <T extends Item>(item: T) => (isLiveStation(item) ? null : item);

const RECONNECT_WINDOW_MS = 60_000;
const MAX_RECONNECTS = 3;

// A live stream that "ends" has dropped. Reconnect a few times, then let the queue move on.
export function createReconnectBudget() {
  let entry: string | null = null;
  let attempts: number[] = [];
  return (entryId: string, now = Date.now()) => {
    if (entry !== entryId) {
      entry = entryId;
      attempts = [];
    }
    attempts = attempts.filter((at) => now - at < RECONNECT_WINDOW_MS);
    if (attempts.length >= MAX_RECONNECTS) return false;
    attempts.push(now);
    return true;
  };
}
