import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { resolvePublicUrl } from "../../../lib/publicUrl.ts";
import { openHls } from "./hls.ts";

const MAX_REDIRECTS = 5;
const IDLE_TIMEOUT_MS = 20_000;
const MAX_PART_BYTES = 8 * 1024 * 1024;
const PLAYLIST_TYPE = /mpegurl/i;
const AUDIO_TYPES = new Set([
  "audio/aac",
  "audio/aacp",
  "audio/flac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/opus",
  "application/ogg",
]);

// A station's header is never passed on: browsers read "audio/mpeg, text/html" as a web page.
const audioType = (header = "") => {
  const type = header.replace(/;.*$/s, "").trim().toLowerCase();
  return AUDIO_TYPES.has(type) ? type : null;
};

export const streamTransport = {
  resolve: resolvePublicUrl,
  wait: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
};

async function request(url: string, signal: AbortSignal): Promise<IncomingMessage> {
  const { addresses } = await streamTransport.resolve(url);
  const transport = new URL(url).protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const outgoing = transport.request(
      url,
      {
        signal,
        headers: { "User-Agent": "Aurral", "Accept-Encoding": "identity" },
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0].address, addresses[0].family);
        },
      },
      resolve,
    );
    outgoing.setTimeout(IDLE_TIMEOUT_MS, () => outgoing.destroy(new Error("Station timed out")));
    outgoing.on("error", reject);
    outgoing.end();
  });
}

// Follows redirects, checking each address, and hands back only a successful answer.
async function get(url: string, signal: AbortSignal) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await request(current, signal);
    const status = response.statusCode ?? 0;
    const { location } = response.headers;
    if (status === 200) return { response, url: current };
    response.destroy();
    if (status < 300 || status >= 400 || !location) break;
    current = new URL(location, current).href;
  }
  throw new Error("The station did not answer");
}

async function readPart(response: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_PART_BYTES) throw new Error("The station sent too much at once");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function fetchBytes(url: string, signal: AbortSignal) {
  const { response, url: final } = await get(url, signal);
  return { url: final, body: await readPart(response) };
}

const isPlaylist = (url: string, header = "") =>
  PLAYLIST_TYPE.test(header) || new URL(url).pathname.toLowerCase().endsWith(".m3u8");

async function open(url: string, signal: AbortSignal) {
  const { response, url: final } = await get(url, signal);
  const header = response.headers["content-type"];
  if (isPlaylist(final, header)) {
    const playlist = { url: final, body: await readPart(response) };
    return openHls(playlist, fetchBytes, streamTransport.wait, signal);
  }
  const type = audioType(header);
  if (type) return { body: response, type };
  response.destroy();
  return null;
}

export async function relayPublicStream(
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
): Promise<boolean> {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
  // The player sends HEAD for loudness; answering it must not open a connection to the station.
  if (req.method === "HEAD") {
    res.writeHead(200, { "Content-Type": "audio/mpeg" }).end();
    return true;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  res.once("close", stop);
  try {
    const upstream = await open(url, controller.signal).catch(() => null);
    if (!upstream) return false;
    res.writeHead(200, { "Content-Type": upstream.type });
    await pipeline(upstream.body, res).catch(() => undefined);
    return true;
  } finally {
    res.off("close", stop);
  }
}
