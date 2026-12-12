import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { logger } from "../logger.ts";
import { websocketService } from "../websocketService.ts";
import { getSpeakerSettings, getSpeakerToken } from "./speakerSettings.ts";
import type { HaLink, LinkStatus } from "./haLink.ts";

let link: HaLink | null = null;
let generation = 0;

const NOT_READY = "Add the Home Assistant address, an access token and at least one speaker";

export function stopSpeakers() {
  generation += 1;
  link?.stop();
  link = null;
  websocketService.speakers.setSinks([]);
}

export async function syncSpeakers() {
  stopSpeakers();
  const current = generation;
  const settings = getSpeakerSettings();
  const token = getSpeakerToken();
  if (!settings.enabled || !settings.haUrl || !token || settings.entities.length === 0) return;
  const [{ HaLink }, { HaSink }] = await Promise.all([
    import("./haLink.ts"),
    import("./haSink.ts"),
  ]);
  if (current !== generation) return;
  const next = new HaLink({ url: settings.haUrl, token, entities: settings.entities });
  next.onStatus(() => {
    if (next.status.state === "error") {
      logger.warn("speakers", "Home Assistant link is down", { error: next.status.error });
    }
  });
  link = next;
  websocketService.speakers.setSinks(
    settings.entities.map((entityId) => new HaSink(next, entityId)),
  );
  next.start();
}

export function getSpeakerStatus(): LinkStatus {
  const settings = getSpeakerSettings();
  if (!settings.enabled) return { state: "off", error: null };
  if (link) return link.status;
  const ready = settings.haUrl && getSpeakerToken() && settings.entities.length > 0;
  return { state: "error", error: ready ? null : NOT_READY };
}

export type HaPlayer = {
  entityId: string;
  name: string;
  state: string;
  musicAssistant: boolean;
};

export async function listHomeAssistantPlayers(url: string, token: string): Promise<HaPlayer[]> {
  const { HaSocket, haWebSocketUrl } = await import("./haSocket.ts");
  const socket = new HaSocket(haWebSocketUrl(url), token);
  try {
    await socket.connect();
    const states = await socket.request({ type: "get_states" });
    return playersFromStates(states);
  } finally {
    socket.close();
  }
}

const stateSchema = v.looseObject({
  entity_id: v.string(),
  state: v.optional(v.string(), "unknown"),
  attributes: v.optional(v.record(v.string(), v.unknown()), {}),
});

const PLAY_MEDIA_FEATURE = 512;

export function playersFromStates(states: unknown): HaPlayer[] {
  const players: HaPlayer[] = [];
  for (const item of Array.isArray(states) ? states : []) {
    const parsed = v.safeParse(stateSchema, item);
    if (!parsed.success || !parsed.output.entity_id.startsWith("media_player.")) continue;
    const { entity_id: entityId, state, attributes } = parsed.output;
    // Only players that accept play_media can be driven; e.g. a Tesla remote cannot.
    const features = attributes.supported_features;
    if (typeof features === "number" && (features & PLAY_MEDIA_FEATURE) === 0) continue;
    const friendly = attributes.friendly_name;
    players.push({
      entityId,
      name: typeof friendly === "string" && friendly !== "" ? friendly : entityId,
      state,
      musicAssistant: "mass_player_type" in attributes,
    });
  }
  return players.sort(
    (a, b) => Number(b.musicAssistant) - Number(a.musicAssistant) || a.name.localeCompare(b.name),
  );
}

export const speakerErrorMessage = (error: unknown) =>
  asAppError(error)?.message ?? "Could not reach Home Assistant";
