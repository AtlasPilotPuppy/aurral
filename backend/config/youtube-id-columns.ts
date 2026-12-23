import type Database from "better-sqlite3";

// The video an imported track came from. Added here and not as a numbered migration: migrations
// are counted by step, so a step another build numbered the same would be skipped on a database
// that already ran this one.
export function ensureYoutubeIdColumns(db: Database.Database) {
  for (const table of ["playlist_tracks", "download_jobs"]) {
    const columns = db.prepare<[], { name: string }>(
      `SELECT name FROM pragma_table_info('${table}')`,
    );
    if (!columns.all().some((column) => column.name === "youtube_id")) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN youtube_id TEXT`);
    }
  }
}
