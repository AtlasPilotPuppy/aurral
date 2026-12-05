import path from "node:path";
import fs from "node:fs/promises";
import { parseFile } from "./musicMetadata.ts";
import {
  downloadedFileEvidence,
  validateDownloadedTrackFile,
} from "./trackMatching/postDownloadValidator.ts";
import { resolveListingFileIsrcs } from "./trackMatching/isrcRecording.ts";
import { mapRequest, trackRequestFor, type ReleaseManifest } from "./releaseManifest.ts";
import { judgeRelease } from "./trackMatching/releaseJudge.ts";

type ManifestJob = Parameters<typeof mapRequest>[1][number];
type AlbumJob = ManifestJob & { upgradeForJobId?: string | null };

export async function assignDownloadedAlbumFiles({
  jobs,
  filePaths,
  source,
  manifest,
  verified = false,
  parseAudio = parseFile,
}: {
  jobs: AlbumJob[];
  filePaths?: string[] | null;
  source: string;
  manifest: ReleaseManifest;
  verified?: boolean;
  parseAudio?: typeof parseFile;
}) {
  const readable = [];
  const seen = new Set();
  for (const filePath of filePaths || []) {
    const resolved = path.resolve(String(filePath || ""));
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat?.isFile()) continue;
    try {
      const parsed = await parseAudio(resolved, { duration: true });
      readable.push({
        filePath: resolved,
        evidence: downloadedFileEvidence(resolved, parsed, { album: manifest.title }),
      });
    } catch {
      // An unreadable file cannot be imported.
    }
  }
  const unreadableCount = (filePaths || []).length - readable.length;
  const failedRelease = (
    reason: string,
    detail: { missing: string[]; unplaced: string[] } | null = null,
  ) => ({
    accepted: [],
    rejected: jobs.map((job) => ({ jobId: job.id, reason })),
    unreadableCount,
    detail,
  });
  const files = await resolveListingFileIsrcs(
    readable.map((entry) => entry.evidence),
    manifest,
  );
  // Tidarr hands over Tidal's finished edition, which lists the release's own tracks at their places and lengths whatever it titles them.
  const catalogue = source === "tidarr";
  const verdict = judgeRelease(manifest, { files }, undefined, { catalogue });
  const { wanted } = mapRequest(manifest, jobs);
  const matchedWanted = [...wanted.keys()].filter(
    (trackIndex) => verdict.fileForTrack[trackIndex] != null,
  ).length;
  const allWantedMatched = wanted.size > 0 && matchedWanted === wanted.size;
  // Tidarr hands over Tidal's finished edition, so a track the two catalogues
  // disagree on is not a cut-short download: the tracks that matched are kept.
  const wholeEdition = source === "tidarr" && matchedWanted > 0;
  const albumConfirmed =
    verdict.assignment.pairs.length >= Math.min(2, manifest.tracks.length) ||
    [...wanted.keys()].every((trackIndex) => {
      const fileIndex = verdict.fileForTrack[trackIndex];
      const file = fileIndex != null ? files[fileIndex] : null;
      const track = manifest.tracks[trackIndex];
      const expectedIds = new Set(
        [track?.recordingMbid, ...(track?.recordingMbidAliases ?? [])].filter(Boolean),
      );
      if (expectedIds.size === 0) return false;
      return Boolean(
        (file?.recordingMbid && expectedIds.has(file.recordingMbid)) ||
        (file?.isrcRecordingMbid && expectedIds.has(file.isrcRecordingMbid)),
      );
    });
  const named = (title: string | undefined, durationMs: number | null | undefined) =>
    `${title || "untitled"} (${durationMs ? Math.round(durationMs / 1000) : "?"}s)`;
  const describeMisses = () =>
    verdict.kind === "rejected"
      ? {
          missing: verdict.missing.map((index) =>
            named(manifest.tracks[index]?.title, manifest.tracks[index]?.durationMs),
          ),
          unplaced: verdict.assignment.unassignedFileIndexes.map((index) =>
            named(files[index]?.title, files[index]?.durationMs),
          ),
        }
      : null;
  if (!verified && unreadableCount) return failedRelease("The album contains unreadable audio");
  if (
    !verified &&
    verdict.kind !== "exact" &&
    !(verdict.reason === "missing-tracks" && (allWantedMatched || wholeEdition) && albumConfirmed)
  ) {
    return failedRelease(verdict.reason, describeMisses());
  }
  const accepted = [];
  const rejected = [];
  // A track this download has no file for goes on to the next source.
  if (!verified && verdict.kind !== "exact") {
    for (const [trackIndex, jobId] of wanted) {
      if (verdict.fileForTrack[trackIndex] == null)
        rejected.push({ jobId, reason: verdict.reason });
    }
  }
  for (const pair of verdict.assignment.pairs) {
    const job = jobs.find((entry) => entry.id === wanted.get(pair.trackIndex));
    if (!job) continue;
    const entry = readable[pair.fileIndex];
    const track = manifest.tracks[pair.trackIndex];
    if (!entry || !track) continue;
    // A file the judge placed by its place and length alone is judged on the title it carries: its identity was settled by the place.
    const carried = verdict.structural.has(pair.trackIndex) ? files[pair.fileIndex]?.title : null;
    const request = trackRequestFor(job, manifest, pair.trackIndex);
    const validation = await validateDownloadedTrackFile({
      request: {
        ...request,
        ...(carried && { trackName: carried }),
        upgradeForJobId: job.upgradeForJobId,
      },
      filePath: entry.filePath,
      source,
      options: {
        parseFile: parseAudio,
        strict: true,
        release: manifest,
        albumImport: true,
        catalogue,
        isrcRecordingMbid: files[pair.fileIndex]?.isrcRecordingMbid ?? null,
      },
    });
    if (validation.valid) {
      accepted.push({
        jobId: job.id,
        filePath: entry.filePath,
        trackNumber: track.trackNumber,
        discNumber: track.discNumber,
        validation,
      });
    } else {
      rejected.push({ jobId: job.id, reason: validation.reason || "no match" });
    }
  }
  return {
    accepted,
    rejected,
    unreadableCount,
    detail: rejected.length > 0 && !verified ? describeMisses() : null,
  };
}
