import path from "node:path";
import fs from "node:fs/promises";
import { availableParallelism } from "node:os";
import type { IAudioMetadata } from "music-metadata";
import { mapWithConcurrency } from "./discovery/helpers.ts";
import { parseFile } from "./musicMetadata.ts";
import {
  downloadedFileEvidence,
  validateDownloadedTrackFile,
} from "./trackMatching/postDownloadValidator.ts";
import { resolveListingFileIsrcs } from "./trackMatching/isrcRecording.ts";
import { mapRequest, trackRequestFor, type ReleaseManifest } from "./releaseManifest.ts";
import { isPartialRelease, judgeRelease } from "./trackMatching/releaseJudge.ts";

type ManifestJob = Parameters<typeof mapRequest>[1][number];
type AlbumJob = ManifestJob & { upgradeForJobId?: string | null };
type ListedFile = Awaited<ReturnType<typeof resolveListingFileIsrcs>>[number] &
  ReturnType<typeof downloadedFileEvidence>;

const ALBUM_PARSE_CONCURRENCY = 4;
const albumValidationConcurrency = () => Math.min(4, Math.max(1, availableParallelism()));

async function parseReadableAlbumFiles(
  filePaths: string[] | null | undefined,
  manifestTitle: string,
  source: string,
  parseAudio: typeof parseFile,
) {
  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const filePath of filePaths || []) {
    const resolved = path.resolve(String(filePath || ""));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    uniquePaths.push(resolved);
  }
  const results = await mapWithConcurrency(
    uniquePaths,
    ALBUM_PARSE_CONCURRENCY,
    async (resolved) => {
      const stat = await fs.stat(resolved).catch(() => null);
      if (!stat?.isFile()) return null;
      try {
        const parsed = await parseAudio(resolved, { duration: true });
        return {
          filePath: resolved,
          parsed,
          evidence: downloadedFileEvidence(resolved, parsed, { album: manifestTitle, source }),
        };
      } catch {
        return null;
      }
    },
  );
  return results.filter(
    (
      entry,
    ): entry is {
      filePath: string;
      parsed: IAudioMetadata;
      evidence: ReturnType<typeof downloadedFileEvidence>;
    } => entry !== null,
  );
}

function trackMatchesRecordingEvidence(
  track: ReleaseManifest["tracks"][number] | undefined,
  file: Awaited<ReturnType<typeof resolveListingFileIsrcs>>[number] | null,
) {
  const expectedIds = new Set(
    [track?.recordingMbid, ...(track?.recordingMbidAliases ?? [])].filter(Boolean),
  );
  if (expectedIds.size === 0 || !file) return false;
  return Boolean(
    (file.recordingMbid && expectedIds.has(file.recordingMbid)) ||
    (file.isrcRecordingMbid && expectedIds.has(file.isrcRecordingMbid)),
  );
}

const relabeledTracks = (verdict: ReturnType<typeof judgeRelease>) =>
  verdict.kind === "rejected" ? verdict.relabeled : [];

function isAlbumReleaseConfirmed(
  manifest: ReleaseManifest,
  verdict: ReturnType<typeof judgeRelease>,
  wanted: Map<number, string>,
  files: Awaited<ReturnType<typeof resolveListingFileIsrcs>>,
  wholeEdition: boolean,
  manualSelection: boolean,
) {
  const matchedWanted = [...wanted.keys()].filter(
    (trackIndex) => verdict.fileForTrack[trackIndex] != null,
  ).length;
  if (wanted.size === 0) return false;
  const allWantedMatched = [...wanted.keys()].every(
    (trackIndex) =>
      verdict.fileForTrack[trackIndex] != null || relabeledTracks(verdict).includes(trackIndex),
  );
  // A download the user picked may lack requested tracks, such as an edition
  // without the bonus tracks, and so may a catalogue edition. Other automatic
  // grabs need every requested track so they never mix editions.
  const partialAllowed = manualSelection || (wholeEdition && matchedWanted > 0);
  if (!allWantedMatched && !partialAllowed) return false;
  if (verdict.assignment.pairs.length >= Math.min(2, manifest.tracks.length)) return true;
  return [...wanted.keys()].every((trackIndex) => {
    const fileIndex = verdict.fileForTrack[trackIndex];
    const file = fileIndex != null ? (files[fileIndex] ?? null) : null;
    return trackMatchesRecordingEvidence(manifest.tracks[trackIndex], file);
  });
}

const namedTrack = (title: string | undefined, durationMs: number | null | undefined) =>
  `${title || "untitled"} (${durationMs ? Math.round(durationMs / 1000) : "?"}s)`;

// What the release lists that the download lacks, and what the download holds that the release does not list.
function describeMisses(
  manifest: ReleaseManifest,
  verdict: ReturnType<typeof judgeRelease>,
  files: ListedFile[],
) {
  if (verdict.kind !== "rejected") return null;
  return {
    missing: verdict.missing.map((index) =>
      namedTrack(manifest.tracks[index]?.title, manifest.tracks[index]?.durationMs),
    ),
    unplaced: verdict.assignment.unassignedFileIndexes.map((index) =>
      namedTrack(files[index]?.title, files[index]?.durationMs),
    ),
  };
}

// A track this download has no file for goes on to the next source.
function tracksWithoutFile(
  fileForTrack: (number | null)[],
  wanted: Map<number, string>,
  reason: string,
) {
  return [...wanted]
    .filter(([trackIndex]) => fileForTrack[trackIndex] == null)
    .map(([, jobId]) => ({ jobId, reason }));
}

async function validateAssignedAlbumPairs({
  jobs,
  wanted,
  verdict,
  readable,
  files,
  manifest,
  source,
  catalogue,
  parseAudio,
}: {
  jobs: AlbumJob[];
  wanted: Map<number, string>;
  verdict: ReturnType<typeof judgeRelease>;
  readable: Awaited<ReturnType<typeof parseReadableAlbumFiles>>;
  files: ListedFile[];
  manifest: ReleaseManifest;
  source: string;
  catalogue: boolean;
  parseAudio: typeof parseFile;
}) {
  const outcomes = await mapWithConcurrency(
    verdict.assignment.pairs,
    albumValidationConcurrency(),
    async (pair) => {
      const job = jobs.find((entry) => entry.id === wanted.get(pair.trackIndex));
      const entry = readable[pair.fileIndex];
      const track = manifest.tracks[pair.trackIndex];
      if (!job || !entry || !track) return null;
      // A file the judge placed by its place and length alone is judged on the title it carries: its identity was settled by the place.
      const carried = verdict.structural.has(pair.trackIndex) ? files[pair.fileIndex]?.title : null;
      const validation = await validateDownloadedTrackFile({
        request: {
          ...trackRequestFor(job, manifest, pair.trackIndex),
          ...(carried && { trackName: carried }),
          upgradeForJobId: job.upgradeForJobId,
        },
        filePath: entry.filePath,
        source,
        options: {
          parseFile: parseAudio,
          parsed: entry.parsed,
          strict: true,
          release: manifest,
          albumImport: true,
          catalogue,
          isrcRecordingMbid: files[pair.fileIndex]?.isrcRecordingMbid ?? null,
        },
      });
      return { job, entry, track, validation };
    },
  );
  const accepted = [];
  const rejected = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.validation.valid) {
      accepted.push({
        jobId: outcome.job.id,
        filePath: outcome.entry.filePath,
        trackNumber: outcome.track.trackNumber,
        discNumber: outcome.track.discNumber,
        validation: outcome.validation,
      });
    } else {
      rejected.push({ jobId: outcome.job.id, reason: outcome.validation.reason || "no match" });
    }
  }
  return { accepted, rejected };
}

// A download that is not whole leaves the tracks it has no file for to the next source, and says what it lacked.
function settleAssignment(params: {
  accepted: Awaited<ReturnType<typeof validateAssignedAlbumPairs>>["accepted"];
  rejected: Awaited<ReturnType<typeof validateAssignedAlbumPairs>>["rejected"];
  verdict: ReturnType<typeof judgeRelease>;
  wanted: Map<number, string>;
  verified: boolean;
  manualSelection: boolean;
  manifest: ReleaseManifest;
  files: ListedFile[];
  unreadableCount: number;
}) {
  const { accepted, rejected, verdict, wanted, verified, manifest, files, unreadableCount } =
    params;
  // A download the user picked leaves its missing tracks to the album grab, which fills them.
  if (!verified && !params.manualSelection && verdict.kind !== "exact") {
    const refused = new Set(rejected.map((entry) => entry.jobId));
    rejected.unshift(
      ...tracksWithoutFile(verdict.fileForTrack, wanted, verdict.reason).filter(
        (entry) => !refused.has(entry.jobId),
      ),
    );
  }
  return {
    accepted,
    rejected,
    unreadableCount,
    detail: rejected.length > 0 && !verified ? describeMisses(manifest, verdict, files) : null,
  };
}

export async function assignDownloadedAlbumFiles({
  jobs,
  filePaths,
  source,
  manifest,
  verified = false,
  manualSelection = false,
  parseAudio = parseFile,
}: {
  jobs: AlbumJob[];
  filePaths?: string[] | null;
  source: string;
  manifest: ReleaseManifest;
  verified?: boolean;
  manualSelection?: boolean;
  parseAudio?: typeof parseFile;
}) {
  const readable = await parseReadableAlbumFiles(filePaths, manifest.title, source, parseAudio);
  const unreadableCount = (filePaths || []).length - readable.length;
  const failedRelease = (reason: string, detail: ReturnType<typeof describeMisses> = null) => ({
    accepted: [],
    rejected: jobs.map((job) => ({ jobId: job.id, reason })),
    unreadableCount,
    detail,
  });
  const files = await resolveListingFileIsrcs(
    readable.map((entry) => entry.evidence),
    manifest,
  );
  // Tidarr hands over Tidal's finished edition, which lists the release's own tracks at their places and lengths whatever it titles them,
  // and a track the two catalogues disagree on is not a cut-short download: the tracks that matched are kept.
  const catalogue = source === "tidarr" || source === "plugin:tidarr";
  const verdict = judgeRelease(manifest, { files }, undefined, { catalogue });
  const { wanted } = mapRequest(manifest, jobs);
  if (!verified && unreadableCount) return failedRelease("The album contains unreadable audio");
  const partialExact =
    isPartialRelease(verdict) &&
    isAlbumReleaseConfirmed(manifest, verdict, wanted, files, catalogue, manualSelection);
  if (!verified && verdict.kind !== "exact" && !partialExact) {
    return failedRelease(verdict.reason, describeMisses(manifest, verdict, files));
  }
  const { accepted, rejected } = await validateAssignedAlbumPairs({
    jobs,
    wanted,
    verdict,
    readable,
    files,
    manifest,
    source,
    catalogue,
    parseAudio,
  });
  const relabeled = relabeledTracks(verdict).flatMap((trackIndex) => {
    const jobId = wanted.get(trackIndex);
    return jobId ? [{ jobId, reason: "unrequested-variant" }] : [];
  });
  return settleAssignment({
    accepted,
    rejected: [...rejected, ...relabeled],
    verdict,
    wanted,
    verified,
    manualSelection,
    manifest,
    files,
    unreadableCount,
  });
}
