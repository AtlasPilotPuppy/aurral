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
  error?: string | null;
};

export type SpeakerMedia = {
  url: string;
  mediaPath: string;
  title: string;
  artist: string;
  album: string;
  artwork: string | null;
  durationMs: number | null;
  // Played when the url gives nothing: the clip of a song that can't be played whole.
  fallbackUrl?: string;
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
  // How this speaker is given links, when it is not the way set for Home Assistant's.
  readonly media?: SpeakerMediaUrls;
  // Whether it can play songs that aren't downloaded.
  readonly previews?: boolean;
  // Whether it reports back whatever mediaPath it was given, so that the same song queued
  // twice can be told apart. Home Assistant's only report the address they play.
  readonly echoesMediaPath?: boolean;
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
  // What is played, where that is not the track's own address.
  path?: string;
  fallbackPath?: string;
};

export type SpeakerMediaUrls = {
  url(path: string, userId: number): string | null;
  unavailableReason(): string | null;
};

export type PlayRecorder = {
  nowPlaying(userId: number, track: ConnectTrack): void;
  played(userId: number, track: ConnectTrack): void;
};
