# About this fork

A personal fork of [lklynet/aurral](https://github.com/lklynet/aurral). The work is on `atlas/custom`. For Aurral itself, read
the upstream [documentation](docs/src/content/docs/) and `AGENTS.md`; this page covers what differs.

## What it adds

| Area      | Additions                                                                                                                                                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Speakers  | Home Assistant speakers, and Snapcast speakers through a separate player (not published yet), all in the **Devices** menu. [Setup](docs/src/content/docs/integrations/home-assistant.mdx), [design](docs/architecture/9001-hosted-speakers.md). |
| Search    | Songs the catalogue lacks, from Tidal, MusicBrainz and YouTube.                                                                                                                                                                                 |
| Downloads | Better matching for non-Latin titles and for "Vol." and "Pt." releases, a search limit per source, and a lower-quality copy kept aside as a last resort.                                                                                        |
| Playlists | Several Spotify playlists imported at once.                                                                                                                                                                                                     |
| Radio     | Internet radio and HLS stations.                                                                                                                                                                                                                |
| API       | A request budget of its own for library sync and speaker links, and `x-api-key` on the websocket.                                                                                                                                               |

## Bring in upstream changes

Merge, don't rebase: the fork's history stays, and `git rerere` replays conflicts you have already resolved.

```bash
git config rerere.enabled true
git tag backup/before-upstream-$(date +%Y%m%d)
git fetch upstream
git merge upstream/main
```

- **Migrations:** take upstream's, and never edit a shipped one. Fork columns are added outside the numbered steps
  (`backend/config/youtube-id-columns.ts`). When upstream adds its own column for the same thing, copy the fork's values
  across once, as `carryOverYoutubeIds` in `db-sqlite.ts` does.
- **Recorded results:** if `.tests/track-matching/fixtures/decisions.jsonl` or `.tests/perf/baseline.json` conflict or fail,
  explain every difference first, then record again (`RECORD_DECISIONS=1`, `pnpm run perf:baseline`).
- **Decision records:** the fork's are numbered from 9001, so they don't collide with upstream's.

### Check that nothing was dropped

A merge can drop fork behaviour without a conflict: it happened to the retry of downloads after a sync learns a song's video.
List the tests that disappeared and account for each one:

```bash
git diff backup/before-upstream-YYYYMMDD HEAD -- .tests | grep -E '^-(test|it)\('
```

### Gates

`pnpm run check`, `pnpm test`, `pnpm run test:integration`, `pnpm run build` and `pnpm run docs:build`.
One integration test needs `ps` on the `PATH`.
