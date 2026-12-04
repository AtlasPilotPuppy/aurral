---
name: aurral-fork-workflow
description: Use when changing Aurral itself (the lklynet/aurral source) for atlas's server - fixing search/matching/download behaviour, building and running a custom image, or sending issues/PRs upstream. Covers the fork + branches, why the nightly ignores mounted .ts patches (it runs a compiled bundle), building/verifying images with scripts/aurral-image.sh, running upstream's own gates locally, upstream's contribution rules, the evidence-first discipline (verify a bug on the real network before fixing), and the plan/status of PRs 1a-2c (Hindi/Devanagari search, folk-song covers, multi-source versions). For operating the running service use the `aurral` skill instead.
---

# Aurral fork workflow (changing Aurral, not operating it)

Operating the live service (compose, Authelia, sources, Tidarr/slskd) = skill `aurral`. This skill is for CHANGING Aurral's code and shipping it. Plan with all evidence and decisions: `docs/aurral/PLAN_non_english_search_prs.md` (server_recover). Upstream drafts: `docs/aurral/upstream-drafts/`.

## 1. Runtime truth: mounted `.ts` patches do NOT work on the nightly

- 3.2.0 ran `node backend/server.ts`, so bind-mounting patched `.ts` files over `/app/backend/...` worked.
- The nightly runs `node ... backend/dist/server.mjs`, a COMPILED BUNDLE (245 chunks). Mounted `.ts` files sit in the container and are never loaded. Verify before trusting any mount: `docker inspect aurral --format '{{.Config.Cmd}}'` (contains `dist/server.mjs` = bundle) and grep the bundle for a marker. Tests that import the `.ts` in a separate `node` process prove nothing about the server.
- So changes ship as a CUSTOM IMAGE built from the fork. `scripts/aurral-multiscript-patch.sh` is legacy (refuses `apply`).

## 2. Where things are

- Fork: `AtlasPilotPuppy/aurral` (public), clone `/home/atlas/src/aurral`. Remotes: `origin` = fork (ssh), `upstream` = lklynet/aurral (fetch only; push URL disabled). Branches: `atlas/baseline` = `6aca6bf` = the commit behind the official nightly digest `sha256:0be90accb57609ee060e057ecc6475955264ffc9c84c0b098c7fc62e8b156ac1` (`nightly.1320+6aca6bf`); one branch per PR off `atlas/baseline` (never off a branch that carries this skill); `atlas/skills` carries this skill only. Planned: `atlas/integration` = merge of the PR branches, the image we run.
- Scratch/logs/helper scripts go in the checkout's gitignored `.scratch/` (upstream rule), never committed.
- Images: `aurral-atlas:base-6aca6bf` (unmodified, proven identical to official), `aurral-atlas:1a-785d04d6`. The live container still runs the OFFICIAL nightly digest until a custom image is deliberately deployed (rollback = that digest or 3.2.0).

## 3. Access (ssh needs an unlocked agent)

The `server` key (`~/.ssh/id_ed25519`) is registered on GitHub and accepted, but its private key is passphrase-protected and the Claude session has no agent, so ssh fails with `Permission denied (publickey)` until the USER unlocks it in their own terminal:

```
ssh-agent -a ~/.ssh/agent.sock
SSH_AUTH_SOCK=~/.ssh/agent.sock ssh-add -t 8h ~/.ssh/id_ed25519
```

The clone uses it through its LOCAL `core.sshCommand` (`ssh -o IdentityAgent=/home/atlas/.ssh/agent.sock -o BatchMode=yes`). Never edit global git/ssh config. Check with `SSH_AUTH_SOCK=/home/atlas/.ssh/agent.sock ssh-add -l`. `gh` is logged in as `AtlasPilotPuppy` (scopes `repo`, `read:org`, `admin:public_key`, `gist`; the ssh-key LISTING warning about `admin:ssh_signing_key` is harmless).

## 4. Build and verify an image (`/home/atlas/server_recover/scripts/aurral-image.sh`)

- `build <srcdir> <tag> [app_version]`: `docker build` with the OFFICIAL nightly args (`APP_VERSION=nightly.<run>+<sha7>`, `GITHUB_REPO=lklynet/aurral`, `RELEASE_CHANNEL=nightly`, `linux/amd64`). ~5 s with cache; the backend bundle rebuilds in ~3 s.
- `parity <image> [official]`: image config, sha256 of EVERY `/app` file (the baseline matched the official image on all 1,224 files, so the build is reproducible), node_modules manifests, yt-dlp/ffmpeg/cloudflared, OS packages. Only drift ever seen: OpenSSL 3.5.9 -> 3.5.10 from upstream's unpinned `apt-get upgrade`. Bundle chunk NAMES carry content hashes that ripple, so to see what really changed normalise `-[A-Za-z0-9_-]{8}.mjs` in names and contents before diffing (1a: exactly one chunk, `qbittorrentSource`).
- `smoke <image>`: boots an EMPTY data dir with no network and checks `/api/health/bootstrap` (22 features incl. `desktopApp`). NEVER copy the live data dir (see section 6, rule 2).

## 5. Run upstream's gates locally (they are CI's gates)

Toolchain = upstream's builder image `ghcr.io/voidzero-dev/vite-plus:1.8.0@sha256:648c4e90a1da9f9376ff869e9c1f823faeabc953a0213a67748bbdbdf90b31ae` (user `vp`, `vp`/`pnpm`/`node` on PATH, repo mounted at `/app`, persistent pnpm cache volume `aurral-pnpm-store`, chowned to 1000). Helper `.scratch/run-in-vp.sh '<cmd>'` (recreate if missing):

```sh
I=ghcr.io/voidzero-dev/vite-plus:1.8.0@sha256:648c4e90a1da9f9376ff869e9c1f823faeabc953a0213a67748bbdbdf90b31ae
P=/home/atlas/src/aurral/.scratch/provision
exec docker run --rm -v /home/atlas/src/aurral:/app -v aurral-pnpm-store:/home/vp/.local/share/pnpm/store \
  -v $P/usr/local/bin/ffmpeg:/usr/local/bin/ffmpeg:ro -v $P/etc/fonts:/etc/fonts:ro -v $P/usr/share/fonts:/usr/share/fonts:ro -v $P/usr/share/fontconfig:/usr/share/fontconfig:ro \
  -w /app --entrypoint sh $I -c "$1"
```

Provision once: `docker run --rm --entrypoint tar aurral-atlas:base-6aca6bf -C / -c etc/fonts usr/share/fonts usr/share/fontconfig usr/local/bin/ffmpeg | tar -x -C .scratch/provision`. Install ALL workspaces: `vp install --frozen-lockfile` (the Dockerfile's `--filter` form lacks backend deps). Gates: `pnpm run check`; `pnpm test` (421 files / 3,130 tests, includes the perf baseline); `pnpm run test:integration`; `docker build --check .`; iterate with `pnpm exec vp test run <file> -t "<name>"`. Without CI's ffmpeg + fonts ~300 tests fail (`spawnSync ffmpeg ENOENT`, `Fontconfig error`); `ps` is absent in the image so one integration test ("stops ffmpeg when a client closes a transcoded stream early") fails the same on unmodified main: prove a failure is pre-existing with `git stash push` -> rerun -> `git stash pop`. Failing test FIRST, in an existing test where one fits (extend, do not add), then the fix. A crashed test can leave a 640 MB `core` file in the repo root: delete it.

- Commit INSIDE the container (`git config --global --add safe.directory /app`, name `Atlas`, email `atlas@aircrafts.dev`, `git commit -F .scratch/msg.txt`) so the pre-commit hook (`vp staged`, blocks `main`) runs. Never `--no-verify`. Conventional-commit title; end the message with the `Co-Authored-By` / `Claude-Session` lines.

## 7. Upstream rules (from `AGENTS.md` / `CONTRIBUTING.md` at 6aca6bf)

- Issue FIRST for a bug (search duplicates; read-only `gh search issues`); a FEATURE needs maintainer approval (issue/Discord) BEFORE code. Small focused PRs, one problem each; split bundled features. No new dependencies without a clear need; no new settings where one default would do; "Aurral first": integrations (Tidal/Tidarr, slskd, ...) are optional add-ons, contained, never slower for everyone else.
- **Never open a PR (or file an issue) unless the developer explicitly asks**: approval for one does not extend to the next. PR body: the problem, then the fix, end with `Created with <model> in <harness>.`; every COMMENT posted upstream starts with `> [!NOTE]\n> 🤖 **Claude Sonnet 5.5 responding on behalf of AtlasPilotPuppy**`. Rebase on latest `main` first; real PR, not draft. Do not babysit by polling.
- Rule 1: never `pkill -f` / kill by pattern. Rule 2: NEVER copy a live data dir (it carries working credentials for every integration) - use Eden (`pnpm eden dev`, recorded catalogue; skill `.agents/skills/test-in-eden`) or an empty data dir. Rule 4: `.tests/perf/baseline.json` fails on outbound-call drift: an extra Deezer/Tidal call per search needs maintainer sign-off, never `perf-accepted`. Rule 5: metadata only through `metadataProvider.ts` / `musicbrainzHttp.ts`, only for what the user is looking at.
- Code style: no comments unless a workaround/invariant; no `any`; relative imports end in `.ts`.
- **Oracles (added by upstream #2522, 2026-12-04):** `.tests/**/*.oracle.ts` (@tanstack/oracles) own a growing set of modules (e.g. `titleText.ts` via `title-text.oracle.ts`; also artistCredit, fileReuse, qualityProfileModel, queue, m3u, publicUrl, releaseVersion, spotify export, releaseDate). The LAWS are the maintainers' to adopt: never add/change/weaken one; before changing oracle-owned production code read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md` and use the gap check (`pnpm exec oracle-gaps ...`), never vitest alone. Simplest compliant path for a small fix: put new logic in a NEW module that only imports from the owned file, leave the owned file byte-identical (verify with sha256 in the built image). CI does not run the oracles. Re-read `git diff <base> upstream/main -- AGENTS.md` whenever you rebase: the rules changed once during this work.
- **Rebase before opening** (`git fetch upstream`; `git rev-list --count <base>..upstream/main`), re-run `vp install --frozen-lockfile` (the lockfile changes), and branch new work off `upstream/main`; keep `atlas/baseline` (= 6aca6bf) only as the parity reference for the official image. A branch with no PR yet may be force-pushed (`--force-with-lease`); never rewrite a branch that has an open PR unless asked.

## 8. Evidence first (the 1a lesson)

Verify a bug premise on the REAL service before writing the fix. 1a's Soulseek half was wrong: `soulseekQueryText` cuts Devanagari words at vowel signs (`मंगल गीत` -> `म गल ग त`) but the live Soulseek network splits at marks itself and the split form found MORE files (0/0 whole vs 5/26 users/files; 1/1 vs 4/17; 3/5 vs 4/27). Only the Usenet/Tidarr text (`newznabQueryText`) was a real bug (Tidal via Tidarr: 0 releases for the cut form vs 20 whole). Also: a live container with mounted patches imports the PATCHED module in your test process, so compute "what upstream sends" from the unmodified baseline image. ALWAYS run upstream's own suite on a matching/search RULE change, not only your new test: my first 1b design passed its own tests but broke two upstream guards (`distinct non-Latin titles cannot be selected or verified`, a release-judge case) because two mixed-script titles matched through a shared Latin part; the stricter rule (renditions only bridge mixed vs single-script) came from those failures. Judge a bundle change by the SOURCE diff in the image plus a string literal in `backend/dist` (function names are mangled and a shared-module edit re-binds many chunks), not by chunk count. A crashed test can leave a 600-700 MB `core` file in the checkout root: delete it. Recipes:

- slskd search (read-only network search, key in `secrets/slskd.env`, API `http://192.168.0.12:5030/api/v0`): `POST /searches {searchText, searchTimeout:15000}` -> poll `GET /searches/{id}` until `isComplete` -> `responseCount`/`fileCount` -> `DELETE`.
- Tidal through Tidarr, from the live container with Aurral's own client: `getDownloadClient("tidarr").search(q)` (album releases) and `._get("/proxy/tidal/v1/search", {query, types:"TRACKS", limit, countryCode:"US"})` (tracks with id, artists, duration, ISRC, popularity; the key Aurral already holds; the Tidal token never leaves Tidarr).
- AurralBrainz ISRC check: `metadataProvider.lookupIds(["isrc:<code>"])`; the catalogue is MusicBrainz-derived, so a streaming-only recording is unknown.

## 9. Plan and status (details: the plan doc)

Decisions: (1) runtime = custom image from the fork, validated before pushing; (2) spelling variants (Door/Duur/Durr) = NO phonetic dependency (maintained deps only; Soundex/Metaphone npm libs are 2022-stale and vowel-blind): rely on Tidal/Deezer's own fuzzy engines + identity by ISRC, then artist + length within ~4 s; (3) an imported cover carries the REAL performer's name and that release's cover art; (4) a catalogue (MusicBrainz) hit never hides other versions.

- **1a DONE, FILED:** `newznabQueryText` keeps combining marks. Issue https://github.com/lklynet/aurral/issues/2526, PR https://github.com/lklynet/aurral/pull/2527 (branch `atlas/pr-1a-newznab-combining-marks`, `785d04d6`; CI waits for maintainer approval).
- **1b FILED (2026-12-04, user-approved):** issue https://github.com/lklynet/aurral/issues/2528, PR https://github.com/lklynet/aurral/pull/2529 (branch `atlas/pr-1b-multi-script-credits`, `8b670410`, rebased onto upstream `04e0fdfe`; CI waits for maintainer approval). The matcher compares every script rendition of a title/credit that MIXES scripts against a file tagged in ONE script (upstream unmodified skipped the right file: title 0.25 + `title` contradiction; now selectable). Two titles that both mix scripts still compare as whole texts (upstream's #909 guard `Song がみ` vs `Song かみ`); that regression is pinned in the PR's own test and was proven real by temporarily applying the flawed rule (3 tests fail). Helper lives in a NEW module because `titleText.ts` is oracle-owned. Image `aurral-atlas:1b-8b67041`. Related, not duplicates: #909/#2426 closed, #2241 open and broader. **1c** (split off): the Latin rendition in Soulseek/Usenet queries and Tidal credited-text-first, ONLY after live slskd/Tidal evidence that it finds more.
- **2a** Tidal title-only search + ONE cover recording held for review + manual search lists all; **2b** federated version search (Deezer native, Tidal via Tidarr only when configured, deadlines, perf sign-off); **2c** one-track album requests + "version not obtainable" state. Features: need maintainer approval first.
- Evidence: "Chamba Kitni Door/Duur" - MusicBrainz 0 recordings of it (one "Durr", unobtainable), Deezer 16, Tidal 33, AurralBrainz identifies 0/33 by ISRC.

## 10. Gotchas

- zsh: quote URLs with `?`; avoid lines of `=`; `--include=*.ts` needs quotes. A bash heredoc with unquoted delimiter expands `$`/backticks (use `<<'EOF'`). The harness safety check can misflag an `rm`-looking command: do the same edit with the editor tools, never split a removal to dodge it.
- `docker image inspect --format` on a map prints Go syntax; use `{{index ...}}`/jq-like python instead. `[[ a == b ]]` treats the right side as a glob: quote it.
- Official image has no `ps`/`wget`; use `node -e fetch(...)` inside the container.
