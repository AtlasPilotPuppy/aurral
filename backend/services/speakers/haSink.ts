import type { HaLink, HaState } from "./haLink.ts";
import type {
  SinkControl,
  SinkEnqueue,
  SinkSnapshot,
  SinkStatus,
  SpeakerMedia,
  SpeakerSink,
  SpeakerRepeatMode,
} from "./speakerTypes.ts";

const STATUS: Record<string, SinkStatus> = {
  playing: "playing",
  buffering: "buffering",
  paused: "paused",
};

const isRepeat = (value: unknown): value is SpeakerRepeatMode =>
  value === "off" || value === "all" || value === "one";

const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

// Music Assistant reports a plain URL it was given as "builtin://track/<url>".
const WRAPPED_URL = /^builtin:\/\/[a-z]+\/(https?:\/\/.+)$/i;

function mediaPathOf(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const { pathname } = new URL(value.match(WRAPPED_URL)?.[1] ?? value, "http://aurral.invalid");
    return pathname.startsWith("/api/") ? pathname : null;
  } catch {
    return null;
  }
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

function mediaOf(attributes: HaState["attributes"]) {
  const title = text(attributes.media_title);
  if (!title) return {};
  const artist = text(attributes.media_artist);
  return { media: { title, artist, album: text(attributes.media_album_name) } };
}

function positionTime(state: HaState) {
  const stamp = state.attributes.media_position_updated_at;
  const parsed = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : state.updatedAt;
}

const IDLE_SNAPSHOT: SinkSnapshot = {
  available: false,
  status: "idle",
  mediaPath: null,
  position: 0,
  positionAt: 0,
  duration: 0,
  volume: null,
  muted: false,
  repeat: null,
};

export function snapshotOf(state: HaState | undefined, connected: boolean): SinkSnapshot {
  if (!state || !connected || state.state === "unavailable" || state.state === "unknown") {
    return IDLE_SNAPSHOT;
  }
  const { attributes } = state;
  return {
    available: true,
    status: STATUS[state.state] ?? "idle",
    mediaPath: mediaPathOf(attributes.media_content_id),
    position: number(attributes.media_position) ?? 0,
    positionAt: positionTime(state),
    duration: number(attributes.media_duration) ?? 0,
    volume: number(attributes.volume_level),
    muted: attributes.is_volume_muted === true,
    repeat: isRepeat(attributes.repeat) ? attributes.repeat : null,
    ...mediaOf(attributes),
  };
}

export class HaSink implements SpeakerSink {
  readonly id: string;
  private readonly link: HaLink;
  private loads: Promise<unknown> = Promise.resolve();

  constructor(link: HaLink, entityId: string) {
    this.link = link;
    this.id = entityId;
  }

  get name() {
    const friendly = this.link.get(this.id)?.attributes.friendly_name;
    return typeof friendly === "string" && friendly !== "" ? friendly : this.id;
  }

  snapshot() {
    return snapshotOf(this.link.get(this.id), this.link.connected);
  }

  subscribe(listener: () => void) {
    return this.link.watch(this.id, listener);
  }

  load(items: SpeakerMedia[], mode: SinkEnqueue) {
    const run = this.loads.then(() =>
      this.link.callService("music_assistant", "play_media", this.id, {
        media_id: items.map((item) => item.url),
        enqueue: mode,
      }),
    );
    this.loads = run.catch(() => undefined);
    return run;
  }

  control(action: SinkControl) {
    switch (action.type) {
      case "play":
        return this.call("media_play");
      case "pause":
        return this.call("media_pause");
      case "next":
        return this.call("media_next_track");
      case "previous":
        return this.call("media_previous_track");
      case "seek":
        return this.call("media_seek", { seek_position: action.seconds });
      case "volume":
        return this.call("volume_set", { volume_level: action.level });
      case "mute":
        return this.call("volume_mute", { is_volume_muted: action.muted });
      case "repeat":
        return this.call("repeat_set", { repeat: action.mode });
    }
  }

  private call(service: string, data: Record<string, unknown> = {}) {
    return this.link.callService("media_player", service, this.id, data);
  }
}
