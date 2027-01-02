import { db } from "../../config/db-sqlite.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";

// A job that names no source yet is about to start on the first one. A track
// that moved on to slskd from another source waits in slskd's own line
// (slskdSearchSlots), so it takes no place from new tracks.
const countSearchingStmt = db.prepare<
  [string, string | null, string | null, string | null],
  { count: number }
>(`
  SELECT COUNT(*) AS count FROM jobs
  WHERE queue = ?
    AND state IN ('pending', 'running')
    AND json_extract(payload, '$.phase') = 'search'
    AND NOT (
      json_extract(payload, '$.source') IS 'slskd'
      AND COALESCE(json_array_length(payload, '$.triedSources'), 0) > 0
    )
    AND (? IS NULL OR IFNULL(json_extract(payload, '$.source'), ?) = ?)
`);

export function countSearchingJobs(source: string | null) {
  return countSearchingStmt.get(downloadPipelineQueue.name, source, source, source)?.count ?? 0;
}
