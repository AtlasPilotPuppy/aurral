import type Database from "better-sqlite3";

// Fork tables, made here and not as numbered migrations: migrations are counted by step, so a
// step numbered like an upstream one would be skipped on a database that already ran this one.
export function ensureMediaTables(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_stations (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      name TEXT NOT NULL,
      homepage TEXT,
      favicon TEXT,
      country TEXT,
      codec TEXT,
      bitrate INTEGER
    );
    -- No owner is a directory station; an owned one was added by hand and is that listener's alone.
    CREATE UNIQUE INDEX IF NOT EXISTS media_stations_url
      ON media_stations (url, ifnull(owner_id, 0));
    CREATE TABLE IF NOT EXISTS media_station_favorites (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      station_id INTEGER NOT NULL REFERENCES media_stations(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, station_id)
    );
  `);
}
