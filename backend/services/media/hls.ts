import { spawn } from "node:child_process";
import { Readable } from "node:stream";

// HLS stations, turned into one continuous audio stream so every player hears them alike.

export type FetchBytes = (url: string, signal: AbortSignal) => Promise<Loaded>;
type Loaded = { url: string; body: Buffer };
export type Wait = (ms: number, signal: AbortSignal) => Promise<unknown>;

const LIVE_EDGE_SEGMENTS = 3;
const MAX_STALE_RELOADS = 10;
// The station writes the playlist, so its size and its timing are bounded here.
const MAX_PLAYLIST_BYTES = 256 * 1024;
const MAX_PLAYLIST_LINES = 5000;
const MAX_TARGET_SECONDS = 30;
const UNSUPPORTED = /^#EXT-X-(?:KEY:(?!.*METHOD=NONE)|MAP|BYTERANGE)/m;

const resolve = (value: string, base: string) => new URL(value, base).href;

const tagNumber = (text: string, tag: string, fallback: number) => {
  const found = new RegExp(`^#EXT-X-${tag}:(\\d+)`, "m").exec(text);
  return found ? Number(found[1]) : fallback;
};

const uriLines = (lines: string[]) => lines.filter((line) => line && !line.startsWith("#"));

function bestVariant(lines: string[]) {
  let best: { bandwidth: number; uri: string } | null = null;
  let pending: number | null = null;
  for (const line of lines) {
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      pending = Number(/[:,]BANDWIDTH=(\d+)/.exec(line)?.[1] ?? 0);
    } else if (pending !== null && line && !line.startsWith("#")) {
      if (!best || pending > best.bandwidth) best = { bandwidth: pending, uri: line };
      pending = null;
    }
  }
  return best?.uri;
}

function parsePlaylist(text: string, base: string) {
  if (!text.startsWith("#EXTM3U")) throw new Error("Not a playlist");
  if (UNSUPPORTED.test(text)) throw new Error("This HLS stream is encrypted or unsupported");
  const lines = text.split(/\r?\n/, MAX_PLAYLIST_LINES + 1).map((line) => line.trim());
  if (lines.length > MAX_PLAYLIST_LINES) throw new Error("The playlist is too long");
  const variant = bestVariant(lines);
  if (variant) return { variant: resolve(variant, base) };
  const first = tagNumber(text, "MEDIA-SEQUENCE", 0);
  return {
    segments: uriLines(lines).map((uri, index) => ({
      url: resolve(uri, base),
      sequence: first + index,
    })),
    targetMs:
      Math.min(Math.max(tagNumber(text, "TARGETDURATION", 6), 1), MAX_TARGET_SECONDS) * 1000,
    ended: lines.includes("#EXT-X-ENDLIST"),
  };
}

async function loadMedia(url: string, fetchBytes: FetchBytes, signal: AbortSignal, known?: Loaded) {
  let current = url;
  let loaded = known ?? (await fetchBytes(current, signal));
  for (let depth = 0; depth < 3; depth += 1) {
    if (loaded.body.length > MAX_PLAYLIST_BYTES) throw new Error("The playlist is too large");
    const parsed = parsePlaylist(loaded.body.toString("utf8"), loaded.url);
    if (!("variant" in parsed)) return { ...parsed, url: current };
    current = String(parsed.variant);
    loaded = await fetchBytes(current, signal);
  }
  throw new Error("Playlists nest too deeply");
}

// Packed-audio segments each start with an ID3 timestamp, which is noise in a joined stream.
function withoutId3(bytes: Buffer) {
  if (bytes.length < 10 || bytes.toString("latin1", 0, 3) !== "ID3") return bytes;
  const size = bytes.subarray(6, 10).reduce((total, byte) => total * 128 + (byte & 0x7f), 0);
  return bytes.subarray(10 + size);
}

type Media = Awaited<ReturnType<typeof loadMedia>>;

// The segments not yet played. A station that restarts its encoder counts from the start again.
function unplayed(media: Media, next: number) {
  const last = media.segments.at(-1)?.sequence ?? next;
  const from = last < next - media.segments.length ? 0 : next;
  return media.segments.filter((segment) => segment.sequence >= from);
}

function liveEdge(media: Media) {
  const start = media.ended ? 0 : Math.max(media.segments.length - LIVE_EDGE_SEGMENTS, 0);
  return media.segments[start]?.sequence ?? 0;
}

async function* followSegments(
  playlist: Loaded,
  fetchBytes: FetchBytes,
  wait: Wait,
  signal: AbortSignal,
) {
  let media = await loadMedia(playlist.url, fetchBytes, signal, playlist);
  let next = liveEdge(media);
  let stale = 0;
  while (!signal.aborted && stale < MAX_STALE_RELOADS) {
    const fresh = unplayed(media, next);
    let heard = false;
    for (const segment of fresh) {
      const audio = withoutId3((await fetchBytes(segment.url, signal)).body);
      next = segment.sequence + 1;
      if (audio.length === 0) continue;
      heard = true;
      yield audio;
    }
    if (media.ended) return;
    stale = heard ? 0 : stale + 1;
    await wait(media.targetMs / 2, signal);
    media = await loadMedia(media.url, fetchBytes, signal);
  }
}

// Reads only what it is handed on stdin, so ffmpeg never opens an address itself.
function audioFromTransportStream(input: Readable, signal: AbortSignal) {
  const child = spawn(
    "ffmpeg",
    "-v error -protocol_whitelist pipe -f mpegts -i pipe:0 -vn -c:a copy -f adts pipe:1".split(" "),
    { stdio: ["pipe", "pipe", "ignore"], signal },
  );
  child.on("error", (error) => child.stdout.destroy(error));
  child.stdin.on("error", () => input.destroy());
  input.on("error", () => child.stdin.end()).pipe(child.stdin);
  child.on("close", () => input.destroy());
  return child.stdout;
}

const isTransportStream = (bytes: Buffer) => bytes[0] === 0x47;
const isMp3 = (bytes: Buffer) => bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe6) === 0xe2;

export async function openHls(
  playlist: Loaded,
  fetchBytes: FetchBytes,
  wait: Wait,
  signal: AbortSignal,
) {
  const segments = followSegments(playlist, fetchBytes, wait, signal);
  const first = await segments.next();
  if (first.done) return null;
  const all = Readable.from(
    (async function* () {
      yield first.value;
      yield* segments;
    })(),
    { objectMode: false },
  );
  if (isTransportStream(first.value)) {
    return { body: audioFromTransportStream(all, signal), type: "audio/aac" };
  }
  return { body: all, type: isMp3(first.value) ? "audio/mpeg" : "audio/aac" };
}
