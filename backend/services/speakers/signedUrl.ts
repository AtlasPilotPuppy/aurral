import { createHmac, timingSafeEqual } from "node:crypto";
import { userOps } from "../../db/helpers/index.ts";
import { getSettingsEncryptionKey } from "../../db/helpers/settings.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { toResolvedUser } from "../auth.ts";

export const SIGNED_MEDIA_TTL_MS = 12 * 60 * 60 * 1000;

const SIGNABLE_PATHS = [
  /^\/api\/library\/stream\/[^/]+\/[^/]+$/i,
  /^\/api\/media\/stream\/station\/\d+$/i,
  /^\/api\/library\/artwork\/(?:album|track)\/[^/]+$/i,
  /^\/api\/library\/(?:albums|artists)\/[1-9]\d*\/cover$/i,
  /^\/api\/playlists\/stream\/[^/]+$/i,
  /^\/api\/playlists\/track-artwork\/[^/]+$/i,
  /^\/api\/playlists\/artwork\/[^/]+$/i,
];

// These name the song in the query, so the signature covers that too.
const SIGNABLE_BY_QUERY = [/^\/api\/previews$/i, /^\/api\/deezer\/preview(?:\/\d+\.mp3)?$/i];

const LINK_PARAMS = new Set(["uid", "exp", "sig"]);

const named = (pathname: string, query: Iterable<[string, string | undefined]>) => {
  if (!SIGNABLE_BY_QUERY.some((pattern) => pattern.test(pathname))) return pathname;
  const song = [...query].filter(([key]) => !LINK_PARAMS.has(key));
  return `${pathname}?${new URLSearchParams(song.map(([k, value = ""]) => [k, value]).toSorted())}`;
};

const signature = (subject: string, userId: number, expiresAt: number) =>
  createHmac("sha256", getSettingsEncryptionKey())
    .update(`speaker-media:${subject}|${userId}|${expiresAt}`)
    .digest("base64url");

export const isSignablePath = (pathname: string) =>
  [...SIGNABLE_PATHS, ...SIGNABLE_BY_QUERY].some((pattern) => pattern.test(pathname));

export function signMediaPath(
  pathAndQuery: string,
  userId: number,
  now = Date.now(),
  ttlMs = SIGNED_MEDIA_TTL_MS,
) {
  const url = new URL(pathAndQuery, "http://aurral.invalid");
  if (!isSignablePath(url.pathname)) return null;
  const expiresAt = Math.floor((now + ttlMs) / 1000);
  const subject = named(url.pathname, url.searchParams);
  url.searchParams.set("uid", String(userId));
  url.searchParams.set("exp", String(expiresAt));
  url.searchParams.set("sig", signature(subject, userId, expiresAt));
  return `${url.pathname}${url.search}`;
}

export function resolveSignedMediaUser(
  pathname: string,
  query: Record<string, string | undefined>,
  now = Date.now(),
): RequestUser | null {
  const given = query.sig;
  const userId = Number(query.uid);
  const expiresAt = Number(query.exp);
  if (!given || !Number.isInteger(userId) || !Number.isInteger(expiresAt)) return null;
  if (expiresAt * 1000 <= now || !isSignablePath(pathname)) return null;
  const subject = named(pathname, Object.entries(query));
  const expected = Buffer.from(signature(subject, userId, expiresAt));
  const actual = Buffer.from(given);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  const user = toResolvedUser(userOps.getUserById(userId));
  if (!user || user.status !== "active") return null;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    permissions: user.permissions,
  };
}
