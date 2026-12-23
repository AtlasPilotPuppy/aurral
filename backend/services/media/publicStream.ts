import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import { resolvePublicUrl } from "../../../lib/publicUrl.ts";

const MAX_REDIRECTS = 5;
const IDLE_TIMEOUT_MS = 20_000;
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

export const streamTransport = { resolve: resolvePublicUrl };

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

async function open(url: string, signal: AbortSignal) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await request(current, signal);
    const status = response.statusCode ?? 0;
    const { location } = response.headers;
    if (status >= 300 && status < 400 && location) {
      response.destroy();
      current = new URL(location, current).href;
      continue;
    }
    const type = audioType(response.headers["content-type"]);
    if (status === 200 && type) return { body: response, type };
    response.destroy();
    return null;
  }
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
