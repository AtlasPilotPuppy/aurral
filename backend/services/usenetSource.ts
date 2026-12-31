import fs from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import {
  DownloadFailedError,
  DownloadSourceError,
  type AlbumQuery,
  type DownloadSource,
  type ResolvedTrack,
  type Upgrade,
} from "./download/downloadSource.ts";
import { getDownloadClient, getUsenetClient } from "./download/downloadClientSettings.ts";
import { createSearchResultCache } from "./downloadJobs/searchResultCache.ts";
import {
  buildUsenetSearchQueries,
  isAudioFile,
  isProwlarrMusicQuery,
  newznabQueryText,
  rankUsenetReleases,
  releaseNamesArtist,
  selectRankedUsenetCandidates,
  type UsenetRelease,
  type UsenetSearchContext,
} from "./downloadJobs/usenetReleaseSearch.ts";
import { logger } from "./logger.ts";
import { getPathMappings, resolveLocalPath } from "./pathMappings.ts";
import { mergeSearchResults } from "./pipelineHelpers.ts";
import { prowlarrClient } from "./prowlarrClient.ts";
import { orderAdvertisedQualityCandidates } from "./qualityProfileModel.ts";
import { getQualityProfile } from "./qualityProfile.ts";
import { isAtmosListing, releaseIdentity, tidalAlbumId } from "./tidarrClient.ts";
import type { ReleaseManifest } from "./releaseManifest.ts";
import { withoutHonorifics } from "./trackMatching/artistHonorifics.ts";
import { decideRecording, normalizeMatchText } from "./trackMatching/nativeMatcher.ts";
import { resolveListingFileIsrcs } from "./trackMatching/isrcRecording.ts";
import { judgeRelease } from "./trackMatching/releaseJudge.ts";
import { coreAlbumTitle, normalizeAlbumKey } from "./trackMatching/titleText.ts";
import { isUsenetClientKey, type NzbSourceId } from "./usenetClientCommon.ts";

const MAX_SPELLING_QUERIES = 2;
const MIN_CANDIDATES = 2;
const MAX_CANDIDATES = 5;
const MANUAL_RESULTS = 100;
const SKIPPED_FOLDERS = new Set(["__macosx", ".sync", ".ds_store"]);

const searchResults = createSearchResultCache<UsenetRelease>();

// Whether Tidal lists the track on this album: a title that is not another version, at the length the request has. An album that
// cannot be read is kept. The artist is the album's: a guest or a differently spelled credit on one track does not unseat it.
async function tidalAlbumHoldsTrack(albumId: string, track: ResolvedTrack) {
  const tracks = await getDownloadClient("tidarr").albumTracks(albumId);
  if (!tracks) return true;
  const artists = [track.artistName ?? ""];
  const { candidates } = decideRecording(
    {
      title: track.trackName,
      albumName: track.albumName,
      artists,
      durationMs: track.durationMs,
    },
    tracks.map((entry) => ({
      title: entry.title,
      album: entry.album,
      artists,
      durationMs: entry.durationMs,
    })),
  );
  return candidates.some(
    (entry) => entry.contradictions.length === 0 && entry.evidence.includes("title"),
  );
}

// Tidal credits a name its own way ("Shiv Kumar Sharma" for "Shivkumar Sharma"), and Tidarr's text search finds only the spelling it is
// given. These are the other Latin spellings the release's artists are known by, without a leading title.
function artistSpellings(artistName: string | null | undefined, manifest: ReleaseManifest | null) {
  const spelled = (name: string) => withoutHonorifics(normalizeMatchText(name));
  const known = new Set([spelled(artistName ?? "")]);
  const spellings: string[] = [];
  for (const alias of new Set(manifest?.tracks.flatMap((track) => track.artistAliases))) {
    const key = spelled(alias);
    if (!/^[a-z0-9 ]+$/u.test(key) || known.has(key)) continue;
    known.add(key);
    spellings.push(key);
  }
  return spellings.slice(0, MAX_SPELLING_QUERIES);
}

// How well Tidal's tracklist for an album fits the release, judged as the check after the download will judge the files: every track pairs
// ("exact"), or Tidal's finished edition pairs at least two and the rest go to the next source ("partial", the albumReleaseAssignment.ts rule).
// Tidarr writes a track's version into its title, so the title is read with it; a track whose title reads differently still pairs by its
// place and length (the catalogue pairing), or by its ISRC, which is looked up only for an album that would otherwise be refused, as the check
// after the download looks it up. An album whose tracklist cannot be read is "unread" and still tried. A refused album answers why.
async function judgeTidalAlbum(albumId: string, release: ReleaseManifest) {
  const unread = { fit: "unread" as const, paired: 0, misfit: null };
  const tracks = await getDownloadClient("tidarr").albumTracks(albumId);
  if (!tracks) return unread;
  const files = tracks.map((entry) => ({
    title: entry.title,
    artists: entry.artists,
    album: entry.album,
    durationMs: entry.durationMs,
    trackNumber: entry.trackNumber,
    discNumber: entry.discNumber,
    isrc: entry.isrc,
  }));
  const judge = (listed: typeof files) =>
    judgeRelease(release, { files: listed }, undefined, { catalogue: true });
  const fitOf = (verdict: ReturnType<typeof judge>) => {
    const paired = verdict.assignment.pairs.length;
    if (verdict.kind === "exact") return { fit: "exact" as const, paired, misfit: null };
    if (verdict.reason === "missing-tracks" && paired >= Math.min(2, release.tracks.length))
      return { fit: "partial" as const, paired, misfit: null };
    return null;
  };
  let verdict = judge(files);
  const kept = fitOf(verdict);
  if (kept) return kept;
  if (files.some((file) => file.isrc)) {
    verdict = judge(await resolveListingFileIsrcs(files, release));
    const resolved = fitOf(verdict);
    if (resolved) return resolved;
  }
  if (verdict.kind === "exact") return unread;
  return {
    fit: "refused" as const,
    paired: verdict.assignment.pairs.length,
    misfit: {
      albumId,
      reason: verdict.reason,
      paired: verdict.assignment.pairs.length,
      tidalTracks: tracks.length,
      releaseTracks: release.tracks.length,
      unpaired: verdict.missing.map((index) => release.tracks[index]?.title ?? null),
      unrequested: verdict.extras.map((index) => tracks[index]?.title ?? null),
    },
  };
}

const releaseData = v.object({
  guid: v.nullish(v.string()),
  title: v.string(),
  downloadUrl: v.pipe(v.string(), v.minLength(1)),
  indexerId: v.nullish(v.number()),
  indexer: v.nullish(v.string()),
  score: v.optional(v.number()),
});

type HistoryItem = {
  Status?: string | null;
  status?: string | null;
  FinalDir?: string | null;
  DestDir?: string;
  storage?: string | null;
  path?: string | null;
  folder?: string | null;
  dir?: string | null;
};

const failure = (error: unknown) => asAppError(error)?.message || String(error);

const releaseKey = (release: UsenetRelease) =>
  [release.guid, release.downloadUrl, release.indexerId, release.title]
    .map((entry) =>
      String(entry || "")
        .trim()
        .toLowerCase(),
    )
    .join("\0");

function historyState(item: HistoryItem) {
  const status = String(item.Status || item.status || "").toUpperCase();
  if (["SUCCESS", "WARNING", "COMPLETED"].some((state) => status.startsWith(state)))
    return "success";
  if (["FAILED", "FAILURE", "DELETED"].some((state) => status.startsWith(state))) return "failed";
  return "pending";
}

async function audioFilesUnder(root: string, depth = 0): Promise<string[]> {
  if (depth > 7) return [];
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const files = entries
    .filter((entry) => entry.isFile() && isAudioFile(entry.name))
    .map((entry) => path.join(root, entry.name));
  for (const entry of entries) {
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name.toLowerCase()))
      files.push(...(await audioFilesUnder(path.join(root, entry.name), depth + 1)));
  }
  return files;
}

// The audio files of a finished download, each with its place under the
// download's folder, so the discs of an album keep their own folders.
export async function downloadedAudioFiles(item: HistoryItem, clientKey: string) {
  const mappings = getPathMappings(clientKey);
  const roots = new Set(
    [item.FinalDir, item.DestDir, item.storage, item.path, item.folder, item.dir]
      .map((value) => String(value || "").trim())
      .filter(Boolean)
      .map((value) => path.resolve(resolveLocalPath(value, mappings))),
  );
  const found = new Map<string, string>();
  for (const root of roots) {
    const stat = await fs.stat(root).catch(() => null);
    if (stat?.isFile() && isAudioFile(root)) found.set(root, path.basename(root));
    if (!stat?.isDirectory()) continue;
    for (const file of await audioFilesUnder(root))
      if (!found.has(file)) found.set(file, path.relative(root, file));
  }
  return [...found].map(([file, name]) => ({ file, name }));
}

// Like qBittorrent, Aurral links the files into the folder it gave the
// download, or copies them across disks, and the client lets go of its copy.
async function handOver(item: HistoryItem, clientKey: string, directory: string) {
  const files = await downloadedAudioFiles(item, clientKey);
  for (const { file, name } of files) {
    const target = path.join(directory, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.link(file, target).catch(async (error: unknown) => {
      if (asAppError(error)?.code !== "EEXIST") await fs.copyFile(file, target);
    });
  }
  return files.length;
}

function pendingDownload(id: string) {
  const at = id.indexOf(":");
  const key = id.slice(0, at);
  const nzbId = id.slice(at + 1);
  if (at < 1 || !nzbId || !(key === "tidarr" || isUsenetClientKey(key)))
    throw new DownloadSourceError("this isn't one of its downloads");
  return { client: getUsenetClient(key), nzbId };
}

type SearchOptions = {
  upgrade: Upgrade;
  track: ResolvedTrack | null;
  denied: ReadonlySet<string>;
  release: ReleaseManifest | null;
};

type RankedCandidate = ReturnType<typeof selectRankedUsenetCandidates>[number];

// One search of one source, worked out step by step: what each step listed and took, so the log can say why none is left.
type SearchState = {
  id: NzbSourceId;
  tidarr: boolean;
  album: AlbumQuery;
  track: ResolvedTrack | null;
  manifest: ReleaseManifest | null;
  denied: ReadonlySet<string>;
  albumGrab: boolean;
  context: UsenetSearchContext;
  indexers: Awaited<ReturnType<typeof prowlarrClient.getEnabledUsenetIndexers>>;
  quality: ReturnType<typeof searchQuality>;
  trackCount: number;
  listed: Map<string, UsenetRelease>;
  dropped: {
    denied: number;
    artist: number;
    trackCount: number;
    title: number;
    lossy: number;
    trackList: number;
  };
  queries: string[];
  found: UsenetRelease[];
  seen: Set<string>;
  // Albums the title-only and other-spelling queries found, which the artist's other spellings are allowed to name.
  fallbackFound: UsenetRelease[];
  fallbackSeen: Set<string>;
  fallbackContext: UsenetSearchContext;
  lastError: string;
};

const searchLabelOf = (id: NzbSourceId) => (id === "tidarr" ? "Tidarr" : "Prowlarr");

const searchQuality = (upgrade: Upgrade) => ({
  profile: getQualityProfile(),
  currentTier: upgrade?.currentTier ?? null,
  upgrade: upgrade !== null,
  readName: (entry: { raw: { release: UsenetRelease } }) => entry.raw.release.title,
});

const withReleaseTypes = (
  context: UsenetSearchContext,
  release: ReleaseManifest | null,
): UsenetSearchContext => ({ ...context, secondaryTypes: release?.secondaryTypes });

async function startSearch(
  id: NzbSourceId,
  album: AlbumQuery,
  { upgrade, track, denied, release }: SearchOptions,
): Promise<SearchState> {
  const tidarr = id === "tidarr";
  const albumGrab = !track;
  // A live album's releases say "(Live)"; only the release record says the album is live.
  const context = withReleaseTypes(
    track ?? {
      artistName: album.artist,
      albumName: album.title,
      albumTrackCount: album.tracks.length || null,
      releaseTracks: album.tracks,
    },
    release,
  );
  const indexers = tidarr
    ? []
    : (await prowlarrClient.getEnabledUsenetIndexers().catch(() => [])).filter(
        (indexer) => indexer.musicSearch,
      );
  return {
    id,
    tidarr,
    album,
    track,
    manifest: release,
    denied,
    albumGrab,
    context,
    indexers,
    quality: searchQuality(upgrade),
    // A release is the exact tracklist, so an album with another track count cannot fill it.
    trackCount: albumGrab ? album.tracks.length : 0,
    listed: new Map(),
    dropped: { denied: 0, artist: 0, trackCount: 0, title: 0, lossy: 0, trackList: 0 },
    queries: [],
    found: [],
    seen: new Set(),
    fallbackFound: [],
    fallbackSeen: new Set(),
    fallbackContext: context,
    lastError: "",
  };
}

function runQuery(state: SearchState, query: string): Promise<UsenetRelease[]> {
  if (state.tidarr) return getDownloadClient("tidarr").search(query);
  if (isProwlarrMusicQuery(query)) {
    return prowlarrClient.search(query, { type: "music", indexers: state.indexers });
  }
  return prowlarrClient.search(query);
}

const countGap = (state: SearchState, release: UsenetRelease) =>
  state.trackCount && release.tracks != null ? Math.abs(release.tracks - state.trackCount) : 0;

// Tidarr lists Tidal's own artist and track count for each album. A deluxe or shortened
// edition is still the album, a studio album is not the release of a live set, and a cover
// or tribute that only names the artist is not the artist's.
function refusal(state: SearchState, release: UsenetRelease, named: UsenetSearchContext) {
  if (state.denied.has(releaseIdentity(release.guid))) return "denied";
  if (state.tidarr && release.artist && !releaseNamesArtist(named, release.artist)) return "artist";
  const tooMany = state.tidarr
    ? countGap(state, release) > Math.max(2, Math.ceil(state.trackCount / 2))
    : state.trackCount && release.tracks != null && release.tracks !== state.trackCount;
  return tooMany ? "trackCount" : null;
}

// Tidarr lists an album once per quality, and every listing downloads as the same item.
function orderedCandidates(state: SearchState) {
  const identities = new Set<string>();
  const candidates = orderAdvertisedQualityCandidates(
    [
      ...rankUsenetReleases(state.found, state.context),
      ...rankUsenetReleases(state.fallbackFound, state.fallbackContext),
    ].filter((entry) => entry.releaseAdmissible && (!state.albumGrab || entry.resolvedAlbumName)),
    state.quality,
  ).filter((entry) => {
    const identity = releaseIdentity(entry.raw.release.guid);
    if (identities.has(identity)) return false;
    if (identity) identities.add(identity);
    return true;
  });
  if (!state.tidarr) return candidates;
  return candidates.toSorted(
    (left, right) =>
      Number(isAtmosListing(left.raw.release.title)) -
        Number(isAtmosListing(right.raw.release.title)) ||
      countGap(state, left.raw.release) - countGap(state, right.raw.release),
  );
}

async function listing(state: SearchState, query: string) {
  const key = `${state.id}\0${query}`;
  state.queries.push(query);
  const cached = searchResults.get(key);
  if (cached) return cached;
  try {
    const fetched = await runQuery(state, query);
    searchResults.set(key, fetched);
    return fetched;
  } catch (error) {
    state.lastError = failure(error);
    logger.warn("usenet", `${searchLabelOf(state.id)} search failed`, {
      query,
      error: state.lastError,
    });
    return [];
  }
}

function tally(state: SearchState, releases: UsenetRelease[], named: UsenetSearchContext) {
  for (const release of releases) {
    const identity = releaseIdentity(release.guid) || release.guid || release.title || "";
    if (state.listed.has(identity)) continue;
    state.listed.set(identity, release);
    const why = refusal(state, release, named);
    if (why) state.dropped[why] += 1;
  }
}

async function searchPrimary(state: SearchState) {
  const queries = buildUsenetSearchQueries(state.context, {
    musicSearch: state.indexers.length > 0,
    albumGrab: state.albumGrab,
  });
  for (const query of queries) {
    if (orderedCandidates(state).length >= MIN_CANDIDATES) break;
    const releases = await listing(state, query);
    tally(state, releases, state.context);
    mergeSearchResults(
      state.found,
      state.seen,
      releases.filter((release) => refusal(state, release, state.context) === null),
      releaseKey,
    );
  }
}

// Tidal's search answers with its own ranking of 20 albums. When the artist and title as MusicBrainz spells them list no album, the
// title alone and the artist's other spellings are tried, and an album found that way must carry the requested title exactly:
// "Positive Feelings" is not "Feelings".
async function searchFallback(state: SearchState) {
  const wantedTitle = normalizeAlbumKey(state.context.albumName);
  if (!state.tidarr || !state.albumGrab || !wantedTitle || orderedCandidates(state).length > 0) {
    return;
  }
  const title = newznabQueryText(coreAlbumTitle(state.context.albumName));
  const spellings = artistSpellings(state.context.artistName, state.manifest);
  state.fallbackContext = { ...state.context, artistAliases: spellings };
  for (const query of [title, ...spellings.map((name) => `${name} ${title}`)]) {
    if (state.queries.includes(query)) continue;
    const releases = await listing(state, query);
    tally(state, releases, state.fallbackContext);
    mergeSearchResults(
      state.fallbackFound,
      state.fallbackSeen,
      releases.filter(
        (release) =>
          refusal(state, release, state.fallbackContext) === null &&
          normalizeAlbumKey(release.album) === wantedTitle,
      ),
      releaseKey,
    );
    if (orderedCandidates(state).length > 0) break;
  }
}

// How many distinct albums the queries found that the title and ranking checks then left out.
function droppedByTitle(state: SearchState, candidates: ReturnType<typeof orderedCandidates>) {
  const found = new Set(
    [...state.found, ...state.fallbackFound].map(({ guid }) => releaseIdentity(guid) || guid),
  );
  const kept = new Set(
    candidates.map(({ raw }) => releaseIdentity(raw.release.guid) || raw.release.guid),
  );
  return Math.max(0, found.size - kept.size);
}

// Tidarr offers every album in four qualities whatever Tidal has, so an album Tidal serves
// only as 96 kbps AAC would download, fail to rate and take the next source's turn.
async function dropLossyAlbums(state: SearchState, candidates: RankedCandidate[]) {
  if (!state.tidarr || candidates.length === 0) return candidates;
  const lossy = await getDownloadClient("tidarr").lossyAlbums(
    candidates.flatMap(({ raw }) => tidalAlbumId(raw.release.guid) ?? []),
  );
  if (lossy.size === 0) return candidates;
  logger.info("usenet", "Tidarr albums skipped: Tidal serves them only as lossy AAC", {
    albums: [...lossy],
  });
  state.dropped.lossy = lossy.size;
  return candidates.filter(({ raw }) => !lossy.has(tidalAlbumId(raw.release.guid) ?? ""));
}

// An album is asked of the albums whose Tidal tracklist the release's pairs with. One that does not would download whole, fail the
// check against the release afterwards, be denied for good, and take Tidarr's single download queue before the next source's turn.
async function keepFittingAlbums(state: SearchState, candidates: RankedCandidate[]) {
  const { manifest } = state;
  if (!state.tidarr || !state.albumGrab || !manifest || candidates.length === 0) return candidates;
  const judged = await Promise.all(
    candidates.map(async (candidate) => {
      const albumId = tidalAlbumId(candidate.raw.release.guid);
      return {
        candidate,
        judgment: albumId
          ? await judgeTidalAlbum(albumId, manifest)
          : { fit: "unread" as const, paired: 0, misfit: null },
      };
    }),
  );
  const unfit = judged.flatMap(({ judgment }) => (judgment.misfit ? [judgment.misfit] : []));
  if (unfit.length > 0) {
    state.dropped.trackList = unfit.length;
    logger.info("usenet", "Tidarr albums skipped: Tidal's track list does not fit the release", {
      albumName: state.album.title,
      albums: unfit,
    });
  }
  // The album whose tracks all pair goes first, then one that cannot be read, then the one that pairs most of them.
  const rank = { exact: 0, unread: 1, partial: 2, refused: 3 };
  return judged
    .filter(({ judgment }) => !judgment.misfit)
    .toSorted(
      (left, right) =>
        rank[left.judgment.fit] - rank[right.judgment.fit] ||
        right.judgment.paired - left.judgment.paired,
    )
    .map(({ candidate }) => candidate);
}

// A track is asked of an album that Tidal lists it on. Live albums are requested by their own tracks, and a
// studio album of the same name downloads whole, lacks the track or holds it at another length, and takes Tidarr's
// single download queue before the next source gets its turn.
async function keepAlbumsHoldingTrack(state: SearchState, candidates: RankedCandidate[]) {
  const { track } = state;
  if (!state.tidarr || !track || candidates.length === 0) return candidates;
  const holds = await Promise.all(
    candidates.map(({ raw }) => {
      const albumId = tidalAlbumId(raw.release.guid);
      return albumId ? tidalAlbumHoldsTrack(albumId, track) : true;
    }),
  );
  const without = candidates.filter((_, index) => !holds[index]);
  if (without.length === 0) return candidates;
  state.dropped.trackList = without.length;
  logger.info("usenet", "Tidarr albums skipped: Tidal does not list the track on them", {
    trackName: track.trackName,
    albums: [...new Set(without.map(({ raw }) => tidalAlbumId(raw.release.guid)))],
  });
  return candidates.filter((_, index) => holds[index]);
}

function logNoCandidates(state: SearchState) {
  const [closest] = state.listed.values();
  logger.info(
    state.tidarr ? "tidarr" : "usenet",
    `No ${state.tidarr ? "Tidarr" : "Usenet"} download candidates after search`,
    {
      artistName: state.context.artistName,
      albumName: state.context.albumName,
      queries: state.queries,
      listed: state.listed.size,
      dropped: state.dropped,
      closest: closest
        ? {
            artist: closest.artist ?? null,
            album: closest.album ?? closest.title ?? null,
            tracks: closest.tracks ?? null,
          }
        : null,
    },
  );
}

async function searchReleases(id: NzbSourceId, album: AlbumQuery, options: SearchOptions) {
  const state = await startSearch(id, album, options);
  await searchPrimary(state);
  await searchFallback(state);
  let candidates = selectRankedUsenetCandidates(orderedCandidates(state), MAX_CANDIDATES);
  state.dropped.title = droppedByTitle(state, orderedCandidates(state));
  candidates = await dropLossyAlbums(state, candidates);
  candidates = await keepFittingAlbums(state, candidates);
  candidates = await keepAlbumsHoldingTrack(state, candidates);
  if (candidates.length === 0 && state.lastError && state.found.length === 0) {
    throw new DownloadSourceError(`${searchLabelOf(id)} search failed: ${state.lastError}`);
  }
  if (candidates.length === 0) logNoCandidates(state);
  return candidates.map(({ raw, score, resolvedAlbumName }) =>
    albumResult(raw.release, resolvedAlbumName, album.artist || state.context.artistName, score),
  );
}

function nzbSource(id: NzbSourceId) {
  const tidarr = id === "tidarr";
  const label = tidarr ? "Tidarr" : "Usenet";
  const Failed = tidarr ? DownloadSourceError : DownloadFailedError;

  const search = (album: AlbumQuery, options: SearchOptions) => searchReleases(id, album, options);

  return {
    id,
    staging: id,
    manualInput: { label: "Search text", placeholder: "Artist and album" },
    albums: {
      search,
      async manualSearch(album, track, input?: string) {
        const query = input || buildUsenetSearchQueries(track)[0];
        if (!query) throw new DownloadSourceError("Type a search text for this track");
        const releases = tidarr
          ? await getDownloadClient("tidarr").search(query)
          : await prowlarrClient.search(query, { limit: MANUAL_RESULTS });
        return releases.map((release) =>
          albumResult(release, null, album.artist || track.artistName, 0),
        );
      },
      async download({ result, directory }) {
        const parsed = v.safeParse(releaseData, result.data);
        if (!parsed.success) throw new DownloadSourceError("No Usenet release URL available");
        const release = parsed.output;
        const indexerClient = tidarr
          ? null
          : prowlarrClient.getIndexerDownloadClient(release.indexerId);
        const client = tidarr ? getDownloadClient("tidarr") : getUsenetClient(indexerClient);
        if (indexerClient && !client.isConfigured())
          throw new DownloadSourceError(`${client.name} is not set up`);
        try {
          const nzb = tidarr
            ? await getDownloadClient("tidarr").fetchNzb(release.guid)
            : await prowlarrClient.downloadNzb(release.downloadUrl, release);
          const { nzbId } = await client.appendNzb({
            name: release.title,
            content: nzb,
            dupeKey: `aurral-${path.basename(directory)}`,
            dupeScore: release.score ?? 0,
          });
          return { pending: `${client.key}:${nzbId}` };
        } catch (error) {
          logger.warn("usenet", "Usenet release could not be sent to the download client", {
            client: client.key,
            releaseTitle: release.title,
            error: failure(error),
          });
          throw new DownloadSourceError(failure(error));
        }
      },
    },
    // A queued, paused, slow, or post-processing download keeps waiting like
    // it would in Lidarr. One that left both the queue and the history is
    // gone, read twice because a download moves from one to the other.
    async status({ id: pendingId, directory }) {
      const { client, nzbId } = pendingDownload(pendingId);
      let item: HistoryItem | null = await client.getHistoryItem(nzbId);
      if (!item) {
        if (await client.getQueueItem(nzbId)) return { done: false };
        item = await client.getHistoryItem(nzbId);
        if (!item) throw new DownloadSourceError(`The ${label} download left the download client`);
      }
      const state = historyState(item);
      if (state === "pending") return { done: false };
      if (state === "failed")
        throw new Failed(`${label} download failed: ${item.Status || item.status || "failed"}`);
      const files = await handOver(item, client.key, directory);
      await client
        .deleteHistoryItem(nzbId, { deleteFiles: true, historyItem: item })
        .catch((error: unknown) =>
          logger.warn("usenet", `Could not remove the ${client.key} history item`, {
            nzbId,
            reason: failure(error),
          }),
        );
      if (files === 0)
        throw new DownloadSourceError(`${label} download completed without audio files`);
      return { done: true };
    },
    // A download is in flight while its client's queue lists it. One that
    // left the queue finished, failed or is post-processing, and `status`
    // tells which. A client that can't be listed names none of its downloads.
    async inFlight(ids) {
      const clientKey = (id: string) => id.slice(0, Math.max(0, id.indexOf(":")));
      const byClient = Map.groupBy(
        ids.filter((id) => clientKey(id) === "tidarr" || isUsenetClientKey(clientKey(id))),
        clientKey,
      );
      const named = await Promise.all(
        [...byClient].map(async ([key, group]) => {
          const queued = await getUsenetClient(key)
            .queued()
            .catch(() => new Map<string, number | null>());
          return group.flatMap((id) => {
            const nzbId = id.slice(key.length + 1);
            return queued.has(nzbId) ? [[id, queued.get(nzbId) ?? null] as const] : [];
          });
        }),
      );
      return new Map(named.flat());
    },
    // A download Aurral no longer wants leaves the client with its files.
    // Removal counts only once the client confirms it or no longer lists it.
    async discard(pendingId) {
      const { client, nzbId } = pendingDownload(pendingId);
      if (!client.isConfigured()) throw new Error(`${client.name} is not configured`);
      for (const [remove, lookup] of [
        [() => client.deleteQueueItem(nzbId), () => client.getQueueItem(nzbId)],
        [
          () => client.deleteHistoryItem(nzbId, { deleteFiles: true }),
          () => client.getHistoryItem(nzbId),
        ],
      ] satisfies [() => Promise<unknown>, () => Promise<unknown>][]) {
        if (!(await remove()) && (await lookup()))
          throw new Error(`${client.name} did not confirm item removal`);
      }
    },
  } satisfies DownloadSource;
}

function albumResult(
  release: UsenetRelease,
  album: string | null,
  artist: string | null | undefined,
  score: number,
) {
  const title = String(release.title || "").trim();
  return {
    id: releaseIdentity(release.guid) || String(release.downloadUrl || title),
    title: album || title,
    artist: String(artist || "").trim() || title,
    trackCount: release.tracks ?? null,
    data: {
      guid: release.guid ?? null,
      title,
      downloadUrl: release.downloadUrl ?? "",
      indexerId: release.indexerId ?? null,
      indexer: release.indexer ?? null,
      score,
    },
  };
}

export const usenetSource = nzbSource("usenet");
export const tidarrSource = nzbSource("tidarr");

const legacyStep = v.looseObject({
  phase: v.string(),
  nzbId: v.nullish(v.union([v.string(), v.number()])),
  downloadClient: v.nullish(v.string()),
  manualDownloadClient: v.nullish(v.string()),
  candidates: v.nullish(v.array(v.looseObject({ raw: v.unknown() }))),
});

// A step queued before Usenet used the download source contract searches
// again, and the download it started leaves the client.
export async function removeLegacyUsenetDownload(payload: unknown) {
  const step = v.safeParse(legacyStep, payload);
  if (!step.success || step.output.phase === "search") return false;
  const { nzbId, candidates } = step.output;
  const releases = (candidates ?? []).some(
    ({ raw }) => typeof raw === "object" && raw !== null && "release" in raw,
  );
  if (nzbId == null && !releases) return false;
  if (nzbId != null) {
    const client = getUsenetClient(
      step.output.downloadClient || step.output.manualDownloadClient || null,
    );
    for (const remove of [
      () => client.deleteQueueItem(nzbId),
      () => client.deleteHistoryItem(nzbId, { deleteFiles: true }),
    ])
      await remove().catch((error: unknown) =>
        logger.warn("usenet", "Could not remove a download started before an update", {
          nzbId,
          reason: failure(error),
        }),
      );
  }
  return true;
}
