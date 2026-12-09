import WebSocket from "ws";
import * as v from "valibot";

export class HaAuthError extends Error {}

const messageSchema = v.looseObject({
  type: v.string(),
  id: v.optional(v.number()),
  success: v.optional(v.boolean()),
  result: v.optional(v.unknown()),
  error: v.optional(v.looseObject({ message: v.optional(v.string()) })),
  event: v.optional(v.unknown()),
  message: v.optional(v.string()),
});

type Pending = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

const REQUEST_TIMEOUT_MS = 20_000;
const CONNECT_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const HEARTBEAT_GRACE_MS = 10_000;

export function haWebSocketUrl(base: string) {
  const url = new URL(base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/websocket`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export class HaSocket {
  onClose: (() => void) | null = null;
  private readonly url: string;
  private readonly token: string;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly events = new Map<number, (event: unknown) => void>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { handshakeTimeout: CONNECT_TIMEOUT_MS });
      this.ws = ws;
      let authenticated = false;
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(authTimer);
        if (error) {
          this.closed = true;
          ws.terminate();
          reject(error);
        } else resolve();
      };
      const authTimer = setTimeout(
        () => settle(new Error("Home Assistant did not answer the sign-in")),
        CONNECT_TIMEOUT_MS,
      );
      ws.on("message", (data) => {
        const message = this.parse(data);
        if (!message) return;
        if (authenticated) return this.dispatch(message);
        if (message.type === "auth_required") {
          ws.send(JSON.stringify({ type: "auth", access_token: this.token }));
        } else if (message.type === "auth_ok") {
          authenticated = true;
          this.startHeartbeat();
          settle();
        } else if (message.type === "auth_invalid") {
          settle(new HaAuthError(message.message ?? "Home Assistant rejected the access token"));
        }
      });
      ws.on("error", (error) => settle(error));
      ws.on("close", () => {
        settle(new Error("Could not reach Home Assistant"));
        this.handleClose();
      });
    });
  }

  request(message: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN || this.closed) {
        reject(new Error("Not connected to Home Assistant"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Home Assistant did not answer in time"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ ...message, id }));
    });
  }

  async subscribe(message: Record<string, unknown>, onEvent: (event: unknown) => void) {
    const id = this.nextId;
    this.events.set(id, onEvent);
    try {
      await this.request(message);
    } catch (error) {
      this.events.delete(id);
      throw error;
    }
  }

  close() {
    this.closed = true;
    this.ws?.terminate();
    this.handleClose();
  }

  private parse(data: WebSocket.RawData) {
    try {
      const result = v.safeParse(messageSchema, JSON.parse(data.toString()));
      return result.success ? result.output : null;
    } catch {
      return null;
    }
  }

  private dispatch(message: v.InferOutput<typeof messageSchema>) {
    if (message.type === "pong") {
      this.clearPong();
      return;
    }
    if (message.id === undefined) return;
    if (message.type === "event") {
      this.events.get(message.id)?.(message.event);
      return;
    }
    if (message.type !== "result") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.success === false) {
      pending.reject(new Error(message.error?.message ?? "Home Assistant refused the request"));
    } else pending.resolve(message.result);
  }

  private startHeartbeat() {
    this.heartbeat = setInterval(() => {
      if (this.pongTimer || this.ws?.readyState !== WebSocket.OPEN) return;
      this.ws.send(JSON.stringify({ id: this.nextId++, type: "ping" }));
      this.pongTimer = setTimeout(() => this.ws?.terminate(), HEARTBEAT_GRACE_MS);
      this.pongTimer.unref();
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private clearPong() {
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = null;
  }

  private handleClose() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.clearPong();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Connection to Home Assistant was lost"));
      this.pending.delete(id);
    }
    this.events.clear();
    const notify = this.onClose;
    this.onClose = null;
    notify?.();
  }
}
