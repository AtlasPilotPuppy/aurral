# Hosted devices and speakers

Status: Accepted (fork only, numbered 9001 to stay clear of upstream's)

## Problem

Aurral's player is a remote for any device on the server's Connect roster, but a roster entry is a browser, desktop, or phone session owned by one user. A speaker in the kitchen is none of those. It has no session, many people want to use it, and it never reports anything back to Aurral. We wanted rooms in the Devices menu without teaching the player, the registry, or every menu about speakers, and without making Home Assistant a dependency.

## Decision

A **hosted device** is a roster entry the server owns. `backend/services/speakers/` holds all of it, and the Connect registry has no hunks.

- **One seam, in `websocketService.ts`.** Roster payloads get the hosted devices appended, and `player_attach` and `player_command` aimed at a hosted target go to the host instead of the registry. The host keeps its own attached sessions, checks them against the registry's live sessions, and fans state out to every attached session regardless of user. Every Play, Play next, and Add to queue already follows Connect routing, so no menu changes.
- **The wire gains one optional field.** `hosted?: { available, unsupported }` on a device summary. The device is `kind: "web"`, so older clients render it as a device and ignore the field.
- **The host is generic. The driver is not.** The host works on a `SpeakerSink`: a snapshot, a way to subscribe, and `play`, `pause`, `seek`, `volume`. There are two: Home Assistant's, in `haSink.ts`, over one long-lived WebSocket in `haLink.ts`, and the speaker player's, in `playerLink.ts`.
- **The shadow queue is the host's, and it is short.** Aurral keeps the tracks it sent, each with the user who queued it. The current track comes from what the sink reports: a Home Assistant speaker reports the address it plays, matched by path, and the player echoes the id of the queue entry. The sink's own queue is not read or edited, which is why edits are unsupported.
- **Signed URLs, not a login.** A speaker can't sign in. Aurral hands it a link signed with HMAC over the path, user, and expiry, with the settings encryption key. The `authenticate` middleware accepts it, for GET and HEAD only, on a short allow list of library and playlist stream and artwork paths, and acts as that user. Controllers never see a signed link: the state sent to them carries the token-free source.
- **Plays are recorded by the server.** `lib/playTracker.ts` is the browser's tracker, moved so both use one rule. The host samples the sink while it plays and records to the user who queued the track.
- **Off by default.** With Speakers off there is no socket and no timer, and the Home Assistant modules are never imported. The token is encrypted at rest and never returned by the API. Home Assistant failures show on the Speakers page and as an unavailable device, and never touch native playback.

## Traps

- The controller times out a command after 8 seconds. The host answers at once and runs the Home Assistant call in the background, reporting failure through `playbackError`.
- The registry ignores messages from a null user, so without authentication there is no Connect and so no speakers.
- Signed links end up in Home Assistant's state and recorder history. That is the cost of a speaker that can't authenticate, and the Speakers page says so.
- `export_snapshot` pauses the speaker, because a hand-off to another device must not leave two devices playing.
- Home Assistant's compressed entity events carry diffs. Rebuild an entity from its last full state, and drop attributes listed under `-`, or stale artwork and positions survive.
- A track the sink plays that isn't in the shadow queue records no play.

## The speaker player

Speakers wired to the server's own machines are driven by a separate process (private repo `aurral-snapcast`: Snapserver and a player) instead of Music Assistant, which lost songs from queues and could not play songs with no file.

- **Aurral holds the queue; the player only plays.** The player is not a Connect device and signs in as nobody, so there is nothing to pair: every user sees its speakers, and what one starts another can control.
- **Aurral dials the player**, at `AURRAL_PLAYERS_URL` (for example `ws://aurral-snapcast:4999`). Unset means no socket and the module is never imported. The messages are in `playerProtocol.ts`; the player keeps its own copy.
- **The port has no password.** It must not be published: anything on the containers' network can drive the speakers.
- **Links are relative and signed**, the same kind as Home Assistant's. A song with no file is asked of `/api/previews`, with its clip as the fallback; those two name the song in the query, so their signature covers the query.
- **Restarts.** A restarted player has forgotten its queue: choosing a song again starts it. A restarted Aurral shows what is playing by name, without its queue.

Each source of speakers replaces only its own sinks (`setSinks(sinks, group)`), so saving the Home Assistant settings doesn't touch the player's.
