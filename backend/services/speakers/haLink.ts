import * as v from "valibot";
import { HaAuthError, HaSocket, haWebSocketUrl } from "./haSocket.ts";

export type HaState = {
  entityId: string;
  state: string;
  attributes: Record<string, unknown>;
  updatedAt: number;
};

export type LinkStatus = {
  state: "off" | "connecting" | "connected" | "error";
  error: string | null;
};

type Listener = () => void;

export type HaLinkOptions = {
  url: string;
  token: string;
  entities: string[];
  createSocket?: (url: string, token: string) => HaSocket;
};

const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

const attributesSchema = v.record(v.string(), v.unknown());
const compressedState = v.looseObject({
  s: v.optional(v.string()),
  a: v.optional(attributesSchema),
  lu: v.optional(v.number()),
});
const entityEvent = v.looseObject({
  a: v.optional(v.record(v.string(), compressedState)),
  c: v.optional(
    v.record(
      v.string(),
      v.looseObject({
        "+": v.optional(compressedState),
        "-": v.optional(v.looseObject({ a: v.optional(v.array(v.string())) })),
      }),
    ),
  ),
  r: v.optional(v.array(v.string())),
});

type CompressedState = v.InferOutput<typeof compressedState>;
type EntityEvent = v.InferOutput<typeof entityEvent>;

const addedState = (entityId: string, added: CompressedState): HaState => ({
  entityId,
  state: added.s ?? "unknown",
  attributes: added.a ?? {},
  updatedAt: (added.lu ?? Date.now() / 1000) * 1000,
});

function changedState(current: HaState, change: NonNullable<EntityEvent["c"]>[string]): HaState {
  const patch = change["+"];
  const attributes = { ...current.attributes, ...patch?.a };
  for (const key of change["-"]?.a ?? []) delete attributes[key];
  return {
    entityId: current.entityId,
    state: patch?.s ?? current.state,
    attributes,
    updatedAt: patch?.lu === undefined ? current.updatedAt : patch.lu * 1000,
  };
}

export class HaLink {
  status: LinkStatus = { state: "off", error: null };
  private readonly options: HaLinkOptions;
  private readonly states = new Map<string, HaState>();
  private readonly entityListeners = new Map<string, Set<Listener>>();
  private readonly statusListeners = new Set<Listener>();
  private socket: HaSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private backoff = BACKOFF_START_MS;
  private running = false;

  constructor(options: HaLinkOptions) {
    this.options = options;
  }

  get connected() {
    return this.status.state === "connected";
  }

  get(entityId: string) {
    return this.states.get(entityId);
  }

  watch(entityId: string, listener: Listener) {
    let set = this.entityListeners.get(entityId);
    if (!set) {
      set = new Set();
      this.entityListeners.set(entityId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  onStatus(listener: Listener) {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.connect();
  }

  stop() {
    this.running = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.states.clear();
    this.setStatus({ state: "off", error: null });
  }

  async callService(
    domain: string,
    service: string,
    entityId: string,
    data: Record<string, unknown> = {},
  ) {
    const socket = this.socket;
    if (!socket || !this.connected) throw new Error("Not connected to Home Assistant");
    await socket.request({
      type: "call_service",
      domain,
      service,
      target: { entity_id: entityId },
      service_data: data,
    });
  }

  private setStatus(status: LinkStatus) {
    this.status = status;
    for (const listener of this.statusListeners) listener();
    for (const listeners of this.entityListeners.values()) {
      for (const listener of listeners) listener();
    }
  }

  private async connect() {
    this.setStatus({ state: "connecting", error: null });
    const create = this.options.createSocket ?? ((url, token) => new HaSocket(url, token));
    const socket = create(haWebSocketUrl(this.options.url), this.options.token);
    this.socket = socket;
    try {
      await socket.connect();
      await socket.subscribe(
        { type: "subscribe_entities", entity_ids: this.options.entities },
        (event) => this.apply(event),
      );
    } catch (error) {
      socket.close();
      if (this.socket !== socket) return;
      this.socket = null;
      this.fail(error);
      return;
    }
    if (this.socket !== socket) {
      socket.close();
      return;
    }
    this.backoff = BACKOFF_START_MS;
    socket.onClose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.fail(new Error("Connection to Home Assistant was lost"));
    };
    this.setStatus({ state: "connected", error: null });
  }

  private fail(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    this.setStatus({ state: "error", error: message });
    if (!this.running || error instanceof HaAuthError) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    this.retry = setTimeout(() => {
      this.retry = null;
      if (this.running) void this.connect();
    }, delay);
    this.retry.unref();
  }

  private touch(entityId: string) {
    for (const listener of this.entityListeners.get(entityId) ?? []) listener();
  }

  private apply(event: unknown) {
    const parsed = v.safeParse(entityEvent, event);
    if (!parsed.success) return;
    const { a, c, r } = parsed.output;
    for (const [entityId, added] of Object.entries(a ?? {})) {
      this.states.set(entityId, addedState(entityId, added));
      this.touch(entityId);
    }
    for (const [entityId, change] of Object.entries(c ?? {})) {
      const current = this.states.get(entityId);
      if (!current) continue;
      this.states.set(entityId, changedState(current, change));
      this.touch(entityId);
    }
    for (const entityId of r ?? []) {
      this.states.delete(entityId);
      this.touch(entityId);
    }
  }
}
