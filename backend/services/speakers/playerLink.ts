// Speakers that a player process on the server's network drives. Aurral holds their queues
// and everyone uses them; the player only plays what it is told.
import * as v from "valibot";
import WebSocket, { type RawData } from "ws";
import { logger } from "../logger.ts";
import { playerMessageSchema, type PlayerRequest, type PlayerSnapshot } from "./playerProtocol.ts";
import { signMediaPath } from "./signedUrl.ts";
import type {
  SinkControl,
  SinkEnqueue,
  SinkSnapshot,
  SpeakerMedia,
  SpeakerMediaUrls,
  SpeakerSink,
} from "./speakerTypes.ts";

const RECONNECT_MS = 5000;
const REPLY_TIMEOUT_MS = 15_000;

// Links are relative: the player already knows where it reaches Aurral.
const playerMediaUrls: SpeakerMediaUrls = {
  url: (path, userId) => signMediaPath(path, userId),
  unavailableReason: () => null,
};

const GONE: SinkSnapshot = {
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

class PlayerSink implements SpeakerSink {
  readonly id: string;
  readonly media = playerMediaUrls;
  readonly previews = true;
  readonly echoesMediaPath = true;
  readonly name: string;
  private readonly remoteId: string;
  private readonly request: (message: PlayerRequest) => Promise<void>;
  private state = GONE;
  private readonly listeners = new Set<() => void>();

  constructor(remoteId: string, name: string, request: (message: PlayerRequest) => Promise<void>) {
    this.id = `snapcast.${remoteId}`;
    this.remoteId = remoteId;
    this.name = name;
    this.request = request;
  }

  snapshot() {
    return this.state;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  load(items: SpeakerMedia[], mode: SinkEnqueue) {
    return this.request({ type: "load", id: this.remoteId, mode, items });
  }

  control(action: SinkControl) {
    return this.request({ type: "control", id: this.remoteId, action });
  }

  update(snapshot: PlayerSnapshot) {
    this.state = { ...snapshot, positionAt: Date.now() };
    this.changed();
  }

  lost() {
    // The volume and repeat controls stay, so that the speaker's buttons don't move about.
    this.state = { ...this.state, available: false, status: "idle", mediaPath: null };
    this.changed();
  }

  private changed() {
    for (const listener of this.listeners) listener();
  }
}

type Pending = {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

export class PlayerLink {
  private readonly url: string;
  private readonly reconnectMs: number;
  private readonly onSinks: (sinks: SpeakerSink[]) => void;
  private readonly sinks = new Map<string, PlayerSink>();
  private readonly pending = new Map<string, Pending>();
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private requests = 0;
  private stopped = false;
  private reported = false;

  constructor(options: { url: string; onSinks(sinks: SpeakerSink[]): void; reconnectMs?: number }) {
    this.url = options.url;
    this.onSinks = options.onSinks;
    this.reconnectMs = options.reconnectMs ?? RECONNECT_MS;
  }

  start() {
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.socket?.terminate();
    this.failPending();
  }

  private connect() {
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.on("message", (raw: RawData) => this.receive(raw));
    socket.on("error", (error) => this.report(error.message));
    socket.on("close", () => {
      if (this.stopped) return;
      this.report("The connection closed");
      this.failPending();
      for (const sink of this.sinks.values()) sink.lost();
      this.retry = setTimeout(() => this.connect(), this.reconnectMs);
      this.retry.unref();
    });
  }

  // Once for each time the player goes away, not for every attempt to reach it again.
  private report(error: string) {
    if (this.reported || this.stopped) return;
    this.reported = true;
    logger.warn("speakers", "The speaker player can't be reached", { error });
  }

  private receive(raw: RawData) {
    let data: unknown;
    try {
      data = JSON.parse(String(raw));
    } catch {
      return;
    }
    const parsed = v.safeParse(playerMessageSchema, data);
    if (!parsed.success) return;
    const message = parsed.output;
    if (message.type === "devices") this.adopt(message.devices);
    else if (message.type === "state") this.sinks.get(message.id)?.update(message.snapshot);
    else this.settle(message.requestId, message.ok ? null : (message.error ?? "It didn't work"));
  }

  // A speaker keeps its object, and with it its queue, as long as it keeps its name.
  private adopt(devices: { id: string; name: string }[]) {
    this.reported = false;
    const listed = new Set(devices.map((device) => device.id));
    for (const id of this.sinks.keys()) if (!listed.has(id)) this.sinks.delete(id);
    for (const { id, name } of devices) {
      if (this.sinks.get(id)?.name === name) continue;
      this.sinks.set(id, new PlayerSink(id, name, (message) => this.request(message)));
    }
    this.onSinks([...this.sinks.values()]);
  }

  private request(message: PlayerRequest) {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("The speaker player is not connected"));
    }
    const requestId = String((this.requests += 1));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => this.settle(requestId, "The speaker player didn't answer"),
        REPLY_TIMEOUT_MS,
      );
      timer.unref();
      this.pending.set(requestId, { resolve, reject, timer });
      socket.send(JSON.stringify({ ...message, requestId }));
    });
  }

  private settle(requestId: string, error: string | null) {
    const waiting = this.pending.get(requestId);
    if (!waiting) return;
    this.pending.delete(requestId);
    clearTimeout(waiting.timer);
    if (error === null) waiting.resolve();
    else waiting.reject(new Error(error));
  }

  private failPending() {
    for (const requestId of [...this.pending.keys()]) {
      this.settle(requestId, "The speaker player is not connected");
    }
  }
}
