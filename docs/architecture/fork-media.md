# Fork: stations, podcasts and audiobooks

Status: stations built; podcasts and audiobooks planned. Fork-only: upstream declined podcasts
(#2161) and internet radio (#2321). Not numbered, so it cannot collide with upstream's records.

## Decisions

- Audiobookshelf stays the only store for podcasts and audiobooks. Aurral copies no files.
- New audio is relayed under `/api/media/stream/<kind>/<id>`. That path is what marks a queue item
  as not being a Library track, so queue shapes and the Connect schema are unchanged.
- Tables are created by `ensureMediaTables` after `migrate(db)`, never as numbered migrations.
- The relay only fetches public addresses, re-checks every redirect and passes on audio only.

## Staying current with upstream

`atlas/media` is stacked on `atlas/custom`:

1. Rebase `atlas/custom` onto `upstream/main`, after noting its old commit.
2. `git rebase --onto atlas/custom <old commit> atlas/media`.
3. Run the gates. `.tests/media/seams.test.ts` names any hook the rebase dropped.

New code lives in `media/` folders; upstream files only call into it. Conflicts in generated files
are not merged by hand: take upstream's `backend/db/rows.ts` and run `pnpm run db:types`; take
upstream's `.tests/perf/baseline.json` and re-add only our entries.

## Known limits (stations)

- HLS stations are joined into one audio stream on the server (`hls.ts`). Encrypted and fMP4
  playlists are refused, and transport streams are expected to carry AAC.
- Servers that answer `ICY 200 OK` do not play.
- A station's address must be the stream itself, not a `.pls` or `.m3u` file.
- A speaker's signed link lasts 12 hours, so a reconnect after that fails.
- Subsonic apps get the station's own address and connect to it directly.
- The queue saved for other devices does not include a playing station.
