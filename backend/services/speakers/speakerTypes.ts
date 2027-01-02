import type {
  ConnectExternalTrack,
  ConnectRepeatMode,
  ConnectTrack,
} from "../../../lib/playerConnect.ts";

// Speakers repeat the way Home Assistant does; Smart Repeat needs Aurral's own player.
export type SpeakerRepeatMode = Exclude<ConnectRepeatMode, "smart">;

export type SinkStatus = "playing" | "buffering" | "paused" | "idle";

export type SinkSnapshot = {
  available: boolean;
  status: SinkStatus;
  mediaPath: string | null;
  position: number;
  positionAt: number;
  duration: number;
  volume: number | null;
  muted: boolean;
  repeat: SpeakerRepeatMode | null;
  media?: ConnectExternalTrack;
};

export type SpeakerMedia = {
  url: string;
  mediaPath: string;
  title: string;
  artist: string;
  album: string;
  artwork: string | null;
  durationMs: number | null;
};

export type SinkEnqueue = "replace" | "next" | "add";

export type SinkControl =
  | { type: "play" }
  | { type: "pause" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seek"; seconds: number }
  | { type: "volume"; level: number }
  | { type: "mute"; muted: boolean }
  | { type: "repeat"; mode: SpeakerRepeatMode };

export type SpeakerSink = {
  readonly id: string;
  readonly name: string;
  snapshot(): SinkSnapshot;
  subscribe(listener: () => void): () => void;
  load(items: SpeakerMedia[], mode: SinkEnqueue): Promise<void>;
  control(action: SinkControl): Promise<void>;
};

export type HostedEntry = {
  entryId: string;
  track: ConnectTrack;
  mediaPath: string;
  addedBy: number;
};

export type SpeakerMediaUrls = {
  url(path: string, userId: number): string | null;
  unavailableReason(): string | null;
};

export type PlayRecorder = {
  nowPlaying(userId: number, track: ConnectTrack): void;
  played(userId: number, track: ConnectTrack): void;
};
