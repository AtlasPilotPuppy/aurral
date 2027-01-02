import { randomUUID } from "node:crypto";
import type {
  ConnectCommand,
  ConnectDeviceSummary,
  ConnectPlayerState,
  ConnectQueueSource,
  ConnectTransferPayload,
} from "../../../lib/playerConnect.ts";
import { createPlayTracker } from "../../../lib/playTracker.ts";
import type { HostedEntry, PlayRecorder, SinkSnapshot, SpeakerSink } from "./speakerTypes.ts";

export const START_DEADLINE_MS = 20_000;
const SEEK_TOLERANCE_SECONDS = 3;

export const ALWAYS_UNSUPPORTED = [
  "set_shuffle",
  "toggle_shuffle",
  "set_autoplay",
  "remove_entry",
  "reorder_upcoming",
  "clear_queue",
  "clear_upcoming",
  "undo_clear",
  "start_radio",
  "start_library_queue",
] as const satisfies readonly ConnectCommand["type"][];

export const isSounding = (snapshot: SinkSnapshot) =>
  snapshot.status === "playing" || snapshot.status === "buffering";

const durationOf = (snapshot: SinkSnapshot, entry: HostedEntry | undefined) =>
  snapshot.duration > 0 ? snapshot.duration : (entry?.track.durationMs ?? 0) / 1000;

function externalOf(snapshot: SinkSnapshot, ours: boolean) {
  if (ours || snapshot.status === "idle" || !snapshot.media) return {};
  return { external: snapshot.media };
}

export function positionAt(snapshot: SinkSnapshot, now: number) {
  if (snapshot.status !== "playing") return snapshot.position;
  const position = snapshot.position + Math.max(0, now - snapshot.positionAt) / 1000;
  return snapshot.duration > 0 ? Math.min(position, snapshot.duration) : position;
}

type AfterStart = { seek: number | null; pause: boolean };

export class HostedDevice {
  readonly clientId: string;
  // Sets apart the entries of this queue from those of one before a restart.
  readonly run = randomUUID().slice(0, 8);
  queue: HostedEntry[] = [];
  revision = 1;
  source: ConnectQueueSource | null = null;
  error: string | null = null;
  startDeadline = 0;
  afterStart: AfterStart | null = null;
  volumeTarget: number | null = null;
  volumeBusy = false;
  private sequence = 0;
  private lastIndex = 0;
  private tracked: HostedEntry | null = null;
  private tracker = createPlayTracker();
  private sample: { position: number; at: number } | null = null;
  private sounding = false;

  readonly sink: SpeakerSink;

  constructor(sink: SpeakerSink) {
    this.sink = sink;
    this.clientId = `speaker:${sink.id}`;
  }

  nextEntryId() {
    this.sequence += 1;
    return `s${this.sequence}`;
  }

  replaceQueue(entries: HostedEntry[], source: ConnectQueueSource | null) {
    this.queue = entries;
    this.source = source;
    this.lastIndex = 0;
    this.revision += 1;
    this.error = null;
  }

  insertEntries(at: number, entries: HostedEntry[]) {
    this.queue.splice(at, 0, ...entries);
    this.revision += 1;
    this.error = null;
  }

  begin(now: number, afterStart: AfterStart | null = null) {
    this.startDeadline = now + START_DEADLINE_MS;
    this.afterStart = afterStart;
    this.error = null;
  }

  fail(message: string) {
    this.error = message;
    this.startDeadline = 0;
    this.afterStart = null;
  }

  locate(snapshot: SinkSnapshot) {
    const path = snapshot.mediaPath;
    if (!path) return -1;
    const total = this.queue.length;
    for (let step = 0; step < total; step += 1) {
      const index = (this.lastIndex + step) % total;
      if (this.queue[index]?.mediaPath === path) {
        this.lastIndex = index;
        return index;
      }
    }
    return -1;
  }

  unsupported(snapshot: SinkSnapshot): ConnectCommand["type"][] {
    const list: ConnectCommand["type"][] = [...ALWAYS_UNSUPPORTED];
    if (snapshot.repeat === null) list.push("toggle_repeat");
    if (snapshot.volume === null) list.push("set_volume");
    return list;
  }

  private isStarting(now: number) {
    return this.startDeadline > now;
  }

  summary(now: number): ConnectDeviceSummary {
    const snapshot = this.sink.snapshot();
    const entry = this.queue[this.locate(snapshot)];
    return {
      clientId: this.clientId,
      writerId: this.clientId,
      name: this.sink.name,
      kind: "web",
      canSetVolume: snapshot.volume !== null,
      outputLabel: null,
      hasQueue: entry !== undefined,
      isPlaying: isSounding(snapshot) || this.isStarting(now),
      trackTitle: entry?.track.title ?? null,
      trackArtist: entry?.track.artist ?? null,
      hosted: { available: snapshot.available, unsupported: this.unsupported(snapshot) },
    };
  }

  private problem(snapshot: SinkSnapshot) {
    if (!snapshot.available) return `${this.sink.name} is unavailable`;
    return this.error ?? snapshot.error ?? null;
  }

  state(now: number, includeQueue: boolean): ConnectPlayerState {
    const snapshot = this.sink.snapshot();
    const index = this.locate(snapshot);
    const entry = this.queue[index];
    const starting = this.isStarting(now) && !(isSounding(snapshot) && entry !== undefined);
    const duration = durationOf(snapshot, entry);
    return {
      revision: this.revision,
      queueIncluded: includeQueue,
      ...(includeQueue && {
        queue: this.queue.map((item) => item.track),
        playbackOrder: this.queue.map((_, order) => order),
      }),
      currentIndex: index,
      currentTrack: entry?.track ?? null,
      ...externalOf(snapshot, entry !== undefined || starting),
      source: this.source,
      isPlaying: isSounding(snapshot),
      isStarting: starting,
      isLoading: snapshot.status === "buffering" || starting,
      position: positionAt(snapshot, now),
      duration,
      volume: snapshot.volume ?? 1,
      muted: snapshot.muted,
      canSetVolume: snapshot.volume !== null,
      isShuffleEnabled: false,
      repeatMode: snapshot.repeat ?? "off",
      autoplayEnabled: false,
      outputLabel: this.sink.name,
      playbackError: this.problem(snapshot),
      updatedAt: now,
    };
  }

  exportSnapshot(now: number): ConnectTransferPayload | null {
    const snapshot = this.sink.snapshot();
    const index = this.locate(snapshot);
    if (index < 0) return null;
    return {
      queue: this.queue.map((item) => item.track),
      playbackOrder: this.queue.map((_, order) => order),
      currentIndex: index,
      position: positionAt(snapshot, now),
      isShuffleEnabled: false,
      repeatMode: snapshot.repeat ?? "off",
      source: this.source,
      autoplay: isSounding(snapshot),
    };
  }

  private trackChanged(entry: HostedEntry | null) {
    this.tracked = entry;
    this.tracker = createPlayTracker();
    this.sample = null;
    this.sounding = false;
  }

  takeAfterStart(snapshot: SinkSnapshot) {
    if (!this.afterStart || snapshot.status !== "playing" || this.locate(snapshot) !== 0) {
      return null;
    }
    const action = this.afterStart;
    this.afterStart = null;
    return action;
  }

  observe(snapshot: SinkSnapshot, now: number, recorder: PlayRecorder) {
    const index = this.locate(snapshot);
    const entry = this.queue[index] ?? null;
    if (isSounding(snapshot) && entry) this.startDeadline = 0;
    if (entry?.entryId !== this.tracked?.entryId) this.trackChanged(entry);
    if (!entry || snapshot.status !== "playing") {
      this.tracker.seeking();
      this.sample = null;
      return;
    }
    this.announce(entry, recorder);
    const position = positionAt(snapshot, now);
    this.noteSeek(position, now);
    if (this.tracker.update(position, durationOf(snapshot, entry)) && entry.track.recordHistory) {
      recorder.played(entry.addedBy, entry.track);
    }
  }

  private announce(entry: HostedEntry, recorder: PlayRecorder) {
    if (this.sounding) return;
    this.sounding = true;
    if (entry.track.recordHistory) recorder.nowPlaying(entry.addedBy, entry.track);
  }

  private noteSeek(position: number, now: number) {
    if (this.sample) {
      const expected = this.sample.position + (now - this.sample.at) / 1000;
      if (Math.abs(position - expected) > SEEK_TOLERANCE_SECONDS) this.tracker.seeking();
    }
    this.sample = { position, at: now };
  }
}
