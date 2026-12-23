import { buildAuthenticatedApiUrl } from "../utils/api/core.ts";
import type { QueueTrackInput } from "../utils/audioQueue.ts";

export type Station = {
  id: number;
  name: string;
  homepage: string | null;
  favicon: string | null;
  country: string | null;
  codec: string | null;
  bitrate: number | null;
  favorite: boolean;
  streamPath: string;
};

export const stationDetail = (station: Station) =>
  [station.country, station.codec, station.bitrate ? `${station.bitrate} kbps` : null]
    .filter(Boolean)
    .join(" · ");

export const stationTrack = (station: Station): QueueTrackInput => ({
  id: `station:${station.id}`,
  title: station.name,
  artist: "Live radio",
  src: buildAuthenticatedApiUrl(station.streamPath),
  artwork: station.favicon?.startsWith("https://") ? station.favicon : null,
  recordHistory: false,
});
