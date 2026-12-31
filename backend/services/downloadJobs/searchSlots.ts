import { db } from "../../config/db-sqlite.ts";
import { downloadPipelineQueue } from "../jobs/queues.ts";

// A job that names no source yet is about to start on the first one.
const countSearchingStmt = db.prepare<
  [string, string | null, string | null, string | null],
  { count: number }
>(`
  SELECT COUNT(*) AS count FROM jobs
  WHERE queue = ?
    AND state IN ('pending', 'running')
    AND json_extract(payload, '$.phase') = 'search'
    AND (? IS NULL OR IFNULL(json_extract(payload, '$.source'), ?) = ?)
`);

export function countSearchingJobs(source: string | null) {
  return countSearchingStmt.get(downloadPipelineQueue.name, source, source, source)?.count ?? 0;
}

// Jobs whose slskd search has started, apart from those still waiting a turn.
const countStartedSlskdStmt = db.prepare<[string], { count: number }>(`
  SELECT COUNT(*) AS count FROM jobs
  WHERE queue = ?
    AND state IN ('pending', 'running')
    AND json_extract(payload, '$.phase') = 'search'
    AND json_extract(payload, '$.source') = 'slskd'
    AND json_array_length(payload, '$.searchIds') > 0
`);

export function countStartedSlskdSearches() {
  return countStartedSlskdStmt.get(downloadPipelineQueue.name)?.count ?? 0;
}
