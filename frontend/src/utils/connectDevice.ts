import {
  MAX_CONNECT_MESSAGE_BYTES,
  MAX_CONNECT_QUEUE_ENTRIES,
  type ConnectCommand,
  type ConnectDeviceKind,
  type ConnectQueueSource,
  type ConnectRepeatMode,
  type ConnectTrack,
  type ConnectTransferPayload,
} from "../../../lib/playerConnect.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { apiPathOf, buildAuthenticatedApiUrl } from "./api/core.ts";
import {
  normalizeQueueTrack,
  type QueueEntry,
  type QueueSource,
  type QueueTrackInput,
} from "./audioQueue.ts";
import { desktop } from "./desktop.ts";

export type LocalDeviceIdentity = {
  writerId: string;
  name: string;
  kind: ConnectDeviceKind;
  canSetVolume: boolean;
};

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function detectPlatformLabel(ua: string): { os: string | null; mobile: boolean } {
  if (/iPhone/i.test(ua)) return { os: "iPhone", mobile: true };
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile/i.test(ua))) {
    return { os: "iPad", mobile: true };
  }
  if (/Android/i.test(ua)) return { os: "Android", mobile: true };
  if (/CrOS/i.test(ua)) return { os: "Chromebook", mobile: false };
  if (/Mac OS X|Macintosh/i.test(ua)) return { os: "Mac", mobile: false };
  if (/Windows/i.test(ua)) return { os: "Windows", mobile: false };
  if (/Linux/i.test(ua)) return { os: "Linux", mobile: false };
  return { os: null, mobile: false };
}

function detectBrowserLabel(ua: string): string | null {
  if (/Edg\//i.test(ua)) return "Edge";
  if (/OPR\/|Opera/i.test(ua)) return "Opera";
  if (/Firefox\/|FxiOS/i.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS/i.test(ua)) return "Chrome";
  if (/Safari\//i.test(ua)) return "Safari";
  return null;
}

function desktopPlatformName(platform: string): string | null {
  if (platform === "darwin") return "Mac";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return null;
}

function resolveWebDeviceName(browser: string | null, os: string | null): string {
  if (browser && os) return `${browser} on ${os}`;
  if (os) return `Aurral on ${os}`;
  return browser ?? "Aurral web";
}

function readNavigatorMeta(options: { userAgent?: string; maxTouchPoints?: number }) {
  const env: Partial<typeof globalThis> = globalThis;
  const nav = env.navigator;
  return {
    ua: options.userAgent ?? nav?.userAgent ?? "",
    touchPoints: options.maxTouchPoints ?? nav?.maxTouchPoints ?? 0,
  };
}

export function detectDeviceIdentity(
  options: {
    desktopPlatform?: string | null;
    userAgent?: string;
    maxTouchPoints?: number;
  } = {},
): Omit<LocalDeviceIdentity, "writerId"> {
  const desktopPlatform = options.desktopPlatform ?? desktop?.platform ?? null;
  if (desktopPlatform) {
    const platformName = desktopPlatformName(desktopPlatform);
    return {
      name: platformName ? `Aurral on ${platformName}` : "Aurral Desktop",
      kind: "desktop",
      canSetVolume: true,
    };
  }

  const { ua, touchPoints } = readNavigatorMeta(options);
  const isTouchMac = /Macintosh/i.test(ua) && touchPoints > 1;
  const { os, mobile } = isTouchMac ? { os: "iPad", mobile: true } : detectPlatformLabel(ua);
  const browser = detectBrowserLabel(ua);

  return {
    name: resolveWebDeviceName(browser, os),
    kind: mobile ? "mobile" : "web",
    canSetVolume: os !== "iPhone" && os !== "iPad",
  };
}

export function createLocalDeviceIdentity(): LocalDeviceIdentity {
  const detected = detectDeviceIdentity();
  return {
    ...detected,
    writerId: `${detected.name} ${randomHex(4)}`,
  };
}

function stripTokenParam(raw: string): string {
  const apiPath = apiPathOf(raw);
  if (apiPath) {
    const queryIndex = raw.indexOf("?");
    if (queryIndex < 0) return apiPath;
    const params = new URLSearchParams(raw.slice(queryIndex + 1));
    params.delete("token");
    const rest = params.toString();
    return rest ? `${apiPath}?${rest}` : apiPath;
  }
  try {
    const parsed = new URL(raw);
    parsed.searchParams.delete("token");
    return parsed.toString();
  } catch {
    return raw;
  }
}

function serializeQueueSource(source: QueueSource | null | undefined): ConnectQueueSource | null {
  if (!source) return null;
  return {
    type: source.type,
    id: source.id,
    ...(source.label !== undefined && { label: source.label }),
    ...(source.href !== undefined && { href: source.href }),
    ...(source.seed !== undefined && { seed: source.seed }),
    ...(source.libraryQueue !== undefined && { libraryQueue: source.libraryQueue }),
  };
}

export function deserializeQueueSource(
  source: ConnectQueueSource | null | undefined,
): QueueSource | null {
  if (!source) return null;
  return {
    type: source.type,
    id: source.id,
    ...(source.label !== undefined && { label: source.label }),
    ...(source.href !== undefined && { href: source.href }),
    ...(isRecord(source.seed) && { seed: source.seed }),
    ...(isRecord(source.libraryQueue) && { libraryQueue: source.libraryQueue }),
  };
}

function serializeTrackIds(track: QueueEntry) {
  return {
    artistMbid: track.artistMbid ?? null,
    albumMbid: track.albumMbid ?? null,
    trackMbid: track.trackMbid ?? null,
    libraryTrackId: track.libraryTrackId ?? null,
    libraryAlbumId: track.libraryAlbumId ?? null,
    libraryArtistId: track.libraryArtistId ?? null,
    favoriteId: track.favoriteId ?? null,
  };
}

function serializeTrackRefs(track: QueueEntry) {
  return {
    artworkSource: track.artworkSource ?? null,
    streamFormat: track.streamFormat ?? null,
    durationMs: track.durationMs ?? null,
    isPreview: track.isPreview || undefined,
    recordHistory: track.recordHistory || undefined,
    ...serializeTrackIds(track),
    ...(track.queueSource !== undefined && {
      queueSource: serializeQueueSource(track.queueSource),
    }),
    ...(track.queued && { queued: true }),
  };
}

export function serializeConnectTrack(track: QueueEntry): ConnectTrack {
  return {
    entryId: track.entryId,
    id: String(track.id),
    title: track.title ?? "",
    artist: track.artist ?? "",
    album: track.album ?? "",
    src: stripTokenParam(track.src ?? ""),
    artwork: track.artwork ? stripTokenParam(track.artwork) : null,
    ...serializeTrackRefs(track),
  };
}

export function serializeTrackInput(input: QueueTrackInput): ConnectTrack | null {
  const normalized = normalizeQueueTrack(input);
  if (!normalized.src) return null;
  return serializeConnectTrack({ ...normalized, entryId: `in:${String(normalized.id)}` });
}

function resolveConnectAssetUrl(raw: string): string {
  if (!raw.startsWith("/")) return raw;
  return buildAuthenticatedApiUrl(raw.replace(/^\/api(?=\/)/, ""));
}

function toQueueTrackInput(track: ConnectTrack): QueueTrackInput {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    src: resolveConnectAssetUrl(track.src),
    artwork: track.artwork ? resolveConnectAssetUrl(track.artwork) : null,
    artworkSource: track.artworkSource ?? null,
    streamFormat: track.streamFormat ?? null,
    durationMs: track.durationMs ?? null,
    isPreview: track.isPreview === true,
    recordHistory: track.recordHistory === true,
    artistMbid: track.artistMbid ?? null,
    albumMbid: track.albumMbid ?? null,
    trackMbid: track.trackMbid ?? null,
    libraryTrackId: track.libraryTrackId ?? null,
    libraryAlbumId: track.libraryAlbumId ?? null,
    libraryArtistId: track.libraryArtistId ?? null,
    favoriteId: track.favoriteId ?? null,
  };
}

export function deserializeConnectTrack(track: ConnectTrack): QueueEntry {
  const normalized = normalizeQueueTrack(toQueueTrackInput(track));
  const entryId = track.entryId || `remote:${String(normalized.id)}`;
  return {
    ...normalized,
    entryId,
    ...(track.queueSource !== undefined && {
      queueSource: deserializeQueueSource(track.queueSource),
    }),
    ...(track.queued && { queued: true }),
  };
}

export const CONNECT_QUEUE_LOOK_BEHIND = 20;

export function windowPlaybackOrder<T>(
  queue: T[],
  playbackOrder: number[],
  currentIndex: number,
  limit: number,
): { start: number; queue: T[]; playbackOrder: number[]; currentIndex: number } | null {
  let start = 0;
  let order = playbackOrder;
  if (order.length > limit) {
    const lookBehind = Math.min(CONNECT_QUEUE_LOOK_BEHIND, limit - 1);
    start = Math.max(0, Math.min(currentIndex - lookBehind, order.length - limit));
    order = order.slice(start, start + limit);
  }

  const kept = new Set(order);
  const keptQueue: T[] = [];
  const indexMap = new Map<number, number>();
  for (let index = 0; index < queue.length; index += 1) {
    if (!kept.has(index)) continue;
    const entry = queue[index];
    if (!entry) continue;
    indexMap.set(index, keptQueue.length);
    keptQueue.push(entry);
  }

  const mappedOrder = order
    .map((queueIndex) => indexMap.get(queueIndex))
    .filter((mapped): mapped is number => mapped !== undefined);
  if (mappedOrder.length === 0) return null;
  return {
    start,
    queue: keptQueue,
    playbackOrder: mappedOrder,
    currentIndex: Math.max(0, Math.min(currentIndex - start, mappedOrder.length - 1)),
  };
}

export function buildTransferWindow(
  input: {
    queue: QueueEntry[];
    playbackOrder: number[];
    currentIndex: number;
    position: number;
    isShuffleEnabled: boolean;
    repeatMode: ConnectRepeatMode;
    source: QueueSource | null;
    autoplay: boolean;
  },
  maxEntries: number = MAX_CONNECT_QUEUE_ENTRIES,
): { payload: ConnectTransferPayload; windowStart: number } | null {
  if (input.currentIndex < 0 || input.queue.length === 0) return null;
  const windowLimit = Math.max(1, Math.min(maxEntries, MAX_CONNECT_QUEUE_ENTRIES));
  const windowed = windowPlaybackOrder(
    input.queue,
    input.playbackOrder,
    input.currentIndex,
    windowLimit,
  );
  if (!windowed) return null;

  return {
    windowStart: windowed.start,
    payload: {
      queue: windowed.queue.map(serializeConnectTrack),
      playbackOrder: windowed.playbackOrder,
      currentIndex: windowed.currentIndex,
      position: Number.isFinite(input.position) && input.position > 0 ? input.position : 0,
      isShuffleEnabled: input.isShuffleEnabled,
      repeatMode: input.repeatMode,
      source: serializeQueueSource(input.source),
      autoplay: input.autoplay,
    },
  };
}

export function buildTransferPayload(
  input: Parameters<typeof buildTransferWindow>[0],
  maxEntries: number = MAX_CONNECT_QUEUE_ENTRIES,
): ConnectTransferPayload | null {
  return buildTransferWindow(input, maxEntries)?.payload ?? null;
}

export function deserializeTransferPayload(payload: ConnectTransferPayload) {
  return {
    queue: payload.queue.map(deserializeConnectTrack),
    playbackOrder: payload.playbackOrder,
    currentIndex: payload.currentIndex,
    position: payload.position,
    isShuffleEnabled: payload.isShuffleEnabled,
    repeatMode: payload.repeatMode,
    source: deserializeQueueSource(payload.source),
    autoplay: payload.autoplay,
  };
}

export function fitsConnectMessageBudget(payload: unknown): boolean {
  try {
    return (
      new TextEncoder().encode(JSON.stringify(payload)).byteLength <= MAX_CONNECT_MESSAGE_BYTES
    );
  } catch {
    return false;
  }
}

const COMMAND_REQUEST_ID_PAD = "r".repeat(64);
const COMMAND_CLIENT_ID_PAD = "c".repeat(128);

export function fitsCommandBudget(command: ConnectCommand): boolean {
  return fitsConnectMessageBudget({
    type: "player_command",
    requestId: COMMAND_REQUEST_ID_PAD,
    targetClientId: COMMAND_CLIENT_ID_PAD,
    command,
  });
}

export function interpolatePosition(
  position: number,
  duration: number,
  isPlaying: boolean,
  anchoredAtMs: number,
  nowMs: number,
): number {
  const base = Number.isFinite(position) && position > 0 ? position : 0;
  if (!isPlaying) return duration > 0 ? Math.min(base, duration) : base;
  const elapsed = Math.max(0, (nowMs - anchoredAtMs) / 1000);
  const estimated = base + elapsed;
  return duration > 0 ? Math.min(estimated, duration) : estimated;
}
