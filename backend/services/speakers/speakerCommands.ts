import {
  MAX_CONNECT_QUEUE_ENTRIES,
  type ConnectCommand,
  type ConnectCommandOutcome,
  type ConnectQueueSource,
  type ConnectTrack,
} from "../../../lib/playerConnect.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { HostedDevice, isSounding, positionAt } from "./hostedDevice.ts";
import type {
  HostedEntry,
  SinkControl,
  SpeakerMedia,
  SpeakerMediaUrls,
  SpeakerRepeatMode,
} from "./speakerTypes.ts";

export type CommandContext = {
  userId: number;
  now: number;
  media: SpeakerMediaUrls;
  background(device: HostedDevice, work: Promise<void>): void;
};

type Command<K extends ConnectCommand["type"]> = Extract<ConnectCommand, { type: K }>;
type Handler<K extends ConnectCommand["type"]> = (
  device: HostedDevice,
  context: CommandContext,
  command: Command<K>,
) => ConnectCommandOutcome | Promise<ConnectCommandOutcome>;
export type CommandHandlers = { [K in ConnectCommand["type"]]: Handler<K> };

const PREVIOUS_RESTART_SECONDS = 3;
const REPEAT_CYCLE: Record<SpeakerRepeatMode, SpeakerRepeatMode> = {
  off: "all",
  all: "one",
  one: "off",
};

const fail = (error: string): ConnectCommandOutcome => ({ ok: false, error });
const accepted = (device: HostedDevice, result?: unknown): ConnectCommandOutcome => ({
  ok: true,
  revision: device.revision,
  ...(result !== undefined && { result }),
});

// Connect tracks carry paths relative to the API (/library/stream/1/2), as the browser sends them.
function pathOf(source: string | null | undefined) {
  if (!source?.startsWith("/") || source.startsWith("//")) return null;
  try {
    const url = new URL(source, "http://aurral.invalid");
    // A link to a speaker is signed for its one song, and never carries a sign-in.
    url.searchParams.delete("token");
    const { pathname, search } = url;
    return `${pathname.startsWith("/api/") ? "" : "/api"}${pathname}${search}`;
  } catch {
    return null;
  }
}

function fullSongPath(track: ConnectTrack) {
  if (!track.artist || !track.title) return null;
  const query = new URLSearchParams({ artistName: track.artist, trackName: track.title });
  if (track.album) query.set("albumName", track.album);
  if (track.trackMbid && UUID_REGEX.test(track.trackMbid)) query.set("trackMbid", track.trackMbid);
  const duration = Math.round(track.durationMs ?? 0);
  if (duration > 0) query.set("durationMs", String(duration));
  return `/api/previews?${query}`;
}

// A song that isn't downloaded is played whole where Aurral can find it, as in the browser,
// and as its clip otherwise.
function previewSource(track: ConnectTrack, clip: string) {
  const full = clip.startsWith("/api/previews?") ? clip : (fullSongPath(track) ?? clip);
  return { path: full, ...(full !== clip && { fallbackPath: clip }) };
}

function toMedia(
  entry: HostedEntry,
  context: CommandContext,
  media: SpeakerMediaUrls,
): SpeakerMedia | null {
  const path = entry.path ?? pathOf(entry.track.src);
  const url = path ? media.url(path, entry.addedBy) : null;
  if (!url) return null;
  const artworkPath = pathOf(entry.track.artwork);
  const fallbackUrl = entry.fallbackPath && media.url(entry.fallbackPath, entry.addedBy);
  return {
    url,
    ...(fallbackUrl && { fallbackUrl }),
    mediaPath: entry.mediaPath,
    title: entry.track.title,
    artist: entry.track.artist,
    album: entry.track.album,
    artwork: artworkPath ? media.url(artworkPath, entry.addedBy) : null,
    durationMs: entry.track.durationMs ?? null,
  };
}

const urlsFor = (device: HostedDevice, context: CommandContext) =>
  device.sink.media ?? context.media;

function toEntry(device: HostedDevice, context: CommandContext, track: ConnectTrack) {
  const path = pathOf(track.src);
  if (!path || (track.isPreview && !device.sink.previews)) return null;
  const source = track.isPreview ? previewSource(track, path) : null;
  const entryId = device.nextEntryId();
  const entry: HostedEntry = {
    entryId,
    track: { ...track, entryId },
    mediaPath: device.sink.echoesMediaPath
      ? `${device.run}:${entryId}`
      : new URL(path, "http://aurral.invalid").pathname,
    addedBy: context.userId,
    ...source,
  };
  return toMedia(entry, context, urlsFor(device, context)) ? entry : null;
}

type Prepared = { entries: HostedEntry[]; skipped: number };

function prepare(
  device: HostedDevice,
  context: CommandContext,
  tracks: ConnectTrack[],
): Prepared | { error: string } {
  const reason = urlsFor(device, context).unavailableReason();
  if (reason) return { error: reason };
  const entries: HostedEntry[] = [];
  for (const track of tracks) {
    const entry = toEntry(device, context, track);
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) {
    return { error: "None of these tracks can play on speakers" };
  }
  return { entries, skipped: tracks.length - entries.length };
}

function isPrepared(value: Prepared | { error: string }): value is Prepared {
  return "entries" in value;
}

function send(
  device: HostedDevice,
  context: CommandContext,
  entries: HostedEntry[],
  mode: "replace" | "next" | "add",
) {
  const media = urlsFor(device, context);
  const items = entries.flatMap((entry) => toMedia(entry, context, media) ?? []);
  context.background(device, device.sink.load(items, mode));
}

function replaceFrom(
  device: HostedDevice,
  context: CommandContext,
  startAt: number,
  afterStart: Parameters<HostedDevice["begin"]>[1] = null,
) {
  device.begin(context.now, afterStart);
  send(device, context, device.queue.slice(startAt), "replace");
}

function startIndex(entries: HostedEntry[], startTrackId: string | number | null | undefined) {
  if (startTrackId === null || startTrackId === undefined) return 0;
  const wanted = String(startTrackId);
  const found = entries.findIndex(
    (entry) => entry.track.id === wanted || String(entry.track.libraryTrackId ?? "") === wanted,
  );
  return Math.max(found, 0);
}

const playQueue: Handler<"play_queue"> = (device, context, command) => {
  if (command.tracks.length > MAX_CONNECT_QUEUE_ENTRIES) return fail("Queue is too large");
  const prepared = prepare(device, context, command.tracks);
  if (!isPrepared(prepared)) return fail(prepared.error);
  let { entries } = prepared;
  let at = startIndex(entries, command.startTrackId);
  if (command.shuffle) {
    const first = command.startTrackId == null ? null : entries[at];
    const rest = shuffle(first ? entries.filter((entry) => entry !== first) : entries);
    entries = first ? [first, ...rest] : rest;
    at = 0;
  }
  device.replaceQueue(entries, command.source ?? null);
  replaceFrom(device, context, at);
  return accepted(device, { skipped: prepared.skipped });
};

const isIdle = (device: HostedDevice, now: number) => {
  if (device.startDeadline > now) return false;
  const snapshot = device.sink.snapshot();
  return snapshot.status === "idle" || device.locate(snapshot) < 0;
};

type AddedTracks = { tracks: ConnectTrack[]; source?: ConnectQueueSource | null };

const addTracks =
  (mode: "next" | "add") =>
  (device: HostedDevice, context: CommandContext, command: AddedTracks) => {
    if (isIdle(device, context.now)) {
      return playQueue(device, context, { type: "play_queue", ...command });
    }
    if (device.queue.length + command.tracks.length > MAX_CONNECT_QUEUE_ENTRIES) {
      return fail("Speaker queue is full");
    }
    const prepared = prepare(device, context, command.tracks);
    if (!isPrepared(prepared)) return fail(prepared.error);
    const current = Math.max(device.locate(device.sink.snapshot()), 0);
    device.insertEntries(mode === "next" ? current + 1 : device.queue.length, prepared.entries);
    send(device, context, prepared.entries, mode);
    return accepted(device, { skipped: prepared.skipped });
  };

const skipTo: Handler<"skip_to"> = (device, context, command) => {
  if (command.revision !== undefined && command.revision !== device.revision) {
    return { ok: false, error: "The queue changed. Try again.", revision: device.revision };
  }
  if (!device.queue[command.playbackIndex]) return fail("That track is no longer in the queue");
  replaceFrom(device, context, command.playbackIndex);
  return accepted(device);
};

const previous: Handler<"previous"> = (device, context) => {
  const snapshot = device.sink.snapshot();
  const index = device.locate(snapshot);
  const restart = positionAt(snapshot, context.now) > PREVIOUS_RESTART_SECONDS;
  // A song started elsewhere: only the speaker knows what came before it.
  if (index < 0 && snapshot.media && device.startDeadline <= context.now) {
    context.background(device, device.sink.control({ type: "previous" }));
  } else if (index > 0 && !restart) {
    replaceFrom(device, context, index - 1);
  } else {
    context.background(device, device.sink.control({ type: "seek", seconds: 0 }));
  }
  return accepted(device);
};

const control =
  <K extends ConnectCommand["type"]>(
    action: (device: HostedDevice, command: Command<K>) => SinkControl | null,
  ): Handler<K> =>
  (device, context, command) => {
    const next = action(device, command);
    if (!next) return fail("This speaker can't do that");
    context.background(device, device.sink.control(next));
    return accepted(device);
  };

const clamp = (value: number) => Math.min(1, Math.max(0, value));

const setVolume: Handler<"set_volume"> = (device, context, command) => {
  if (device.sink.snapshot().volume === null) return fail("This speaker has no volume control");
  device.volumeTarget = clamp(command.volume);
  if (device.volumeBusy) return accepted(device);
  device.volumeBusy = true;
  const flush = async () => {
    try {
      while (device.volumeTarget !== null) {
        const level = device.volumeTarget;
        device.volumeTarget = null;
        await device.sink.control({ type: "volume", level });
      }
    } finally {
      device.volumeBusy = false;
    }
  };
  context.background(device, flush());
  return accepted(device);
};

const transferIn: Handler<"transfer_in"> = (device, context, command) => {
  const { snapshot } = command;
  const from = Math.max(snapshot.currentIndex, 0);
  const tracks = snapshot.playbackOrder.slice(from).flatMap((index) => snapshot.queue[index] ?? []);
  const prepared = prepare(device, context, tracks);
  if (!isPrepared(prepared)) return fail(prepared.error);
  device.replaceQueue(prepared.entries, snapshot.source);
  replaceFrom(device, context, 0, {
    seek: snapshot.position > 1 ? snapshot.position : null,
    pause: !snapshot.autoplay,
  });
  const mode = snapshot.repeatMode;
  if ((mode === "all" || mode === "one") && device.sink.snapshot().repeat !== null) {
    context.background(device, device.sink.control({ type: "repeat", mode }));
  }
  return accepted(device, { skipped: prepared.skipped });
};

const exportSnapshot: Handler<"export_snapshot"> = (device, context) => {
  const snapshot = device.exportSnapshot(context.now);
  if (!snapshot) return fail(`Nothing is playing on ${device.sink.name}`);
  context.background(device, device.sink.control({ type: "pause" }));
  return { ok: true, snapshot, revision: device.revision };
};

const unsupported = () => fail("Speakers don't support this yet");

export const COMMAND_HANDLERS: CommandHandlers = {
  play_queue: playQueue,
  queue_next: addTracks("next"),
  add_to_queue: addTracks("add"),
  skip_to: skipTo,
  previous,
  transfer_in: transferIn,
  export_snapshot: exportSnapshot,
  set_volume: setVolume,
  play: control(() => ({ type: "play" })),
  pause: control(() => ({ type: "pause" })),
  toggle_play_pause: control((device) => ({
    type: isSounding(device.sink.snapshot()) ? "pause" : "play",
  })),
  next: control(() => ({ type: "next" })),
  seek: control((_device, command) => ({ type: "seek", seconds: Math.max(0, command.position) })),
  set_muted: control((_device, command) => ({ type: "mute", muted: command.muted })),
  toggle_mute: control((device) => ({ type: "mute", muted: !device.sink.snapshot().muted })),
  toggle_repeat: control((device) => {
    const current = device.sink.snapshot().repeat;
    return current === null ? null : { type: "repeat", mode: REPEAT_CYCLE[current] };
  }),
  set_shuffle: unsupported,
  toggle_shuffle: unsupported,
  set_autoplay: unsupported,
  remove_entry: unsupported,
  reorder_upcoming: unsupported,
  clear_queue: unsupported,
  clear_upcoming: unsupported,
  undo_clear: unsupported,
  start_radio: unsupported,
  start_library_queue: unsupported,
};
