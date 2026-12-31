import * as v from "valibot";
import { db } from "../../config/db-sqlite.ts";
import { parseJobPayload } from "../jobs/queue.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";
import { pluginIdFromSource, pluginSourceLabels } from "../plugins/pluginStore.ts";

const stepSchema = v.looseObject({
  jobId: v.string(),
  phase: v.optional(v.string()),
  source: v.nullish(v.string()),
  searchIds: v.nullish(v.array(v.unknown())),
  heldForName: v.nullish(v.boolean()),
  triedSources: v.nullish(v.array(v.string())),
  albumGroupJobIds: v.nullish(v.array(v.string())),
});

const activeStepsStmt = db.prepare<[string], { id: number; state: string; payload: string }>(
  "SELECT id, state, payload FROM jobs WHERE queue = ? AND state IN ('pending', 'running')",
);
const writeStepStmt = db.prepare("UPDATE jobs SET payload = ? WHERE id = ? AND state = 'pending'");

function activeSteps() {
  return activeStepsStmt.all(downloadPipelineQueue.name).flatMap((row) => {
    const payload = parseJobPayload(row.payload);
    const step = v.safeParse(stepSchema, payload);
    return payload && step.success ? [{ ...row, payload, step: step.output }] : [];
  });
}

// A step that has not run yet still counts a source that was asked before as
// tried, so it is told to ask again.
export function reopenQueuedSources(sourcesByJob: ReadonlyMap<string, string[]>) {
  for (const { id, payload, step } of activeSteps()) {
    const reopened = sourcesByJob.get(step.jobId);
    if (!reopened || !step.triedSources?.some((source) => reopened.includes(source))) continue;
    const triedSources = step.triedSources.filter((source) => !reopened.includes(source));
    writeStepStmt.run(JSON.stringify({ ...payload, triedSources }), id);
  }
}

const NATIVE_LABELS: Record<string, string> = {
  deemix: "Deemix",
  qbittorrent: "qBittorrent",
  slskd: "Soulseek",
  tidarr: "Tidarr",
  usenet: "Usenet",
  ytdlp: "yt-dlp",
};

function sourceLabel(source: string | null | undefined, plugins: () => Map<string, string>) {
  const plugin = pluginIdFromSource(source);
  if (plugin) return plugins().get(plugin) ?? plugin;
  return NATIVE_LABELS[source ?? ""] ?? "a download source";
}

// What a queued step is doing, in words, or nothing for one that downloads.
function stageOf(
  state: string,
  step: v.InferOutput<typeof stepSchema>,
  plugins: () => Map<string, string>,
) {
  if (step.phase === "finalize") return "Moving";
  if (step.phase !== "search" && step.phase !== "waiting") return null;
  if (step.heldForName) return "Waiting for MusicBrainz";
  const label = sourceLabel(step.source, plugins);
  // A slskd search is running once it has an id; the others search in the step.
  const searching =
    step.phase === "search" &&
    (step.source === "slskd" ? Boolean(step.searchIds?.length) : state === "running");
  return searching ? `Searching ${label}` : `Waiting for ${label}`;
}

// The stage of every track with a queued step, including the tracks an album
// download carries. A track with no entry is downloading.
export function queuedStages() {
  let labels: Map<string, string> | null = null;
  const plugins = () => (labels ??= pluginSourceLabels());
  const stages = new Map<string, string>();
  for (const { state, step } of activeSteps()) {
    const stage = stageOf(state, step, plugins);
    if (!stage) continue;
    for (const jobId of [step.jobId, ...(step.albumGroupJobIds ?? [])]) stages.set(jobId, stage);
  }
  return stages;
}
