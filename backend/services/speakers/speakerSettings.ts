import * as v from "valibot";
import { decryptWithKey, encryptWithKey } from "../../config/encryption.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { getSettingsEncryptionKey } from "../../db/helpers/settings.ts";

const SETTING_KEY = "speakers";

const storedSchema = v.object({
  enabled: v.optional(v.boolean(), false),
  haUrl: v.optional(v.string(), ""),
  token: v.optional(v.string(), ""),
  externalBaseUrl: v.optional(v.string(), ""),
  entities: v.optional(v.array(v.string()), []),
});

type Stored = v.InferOutput<typeof storedSchema>;
export type SpeakerSettings = Omit<Stored, "token">;

const readStored = (): Stored =>
  dbOps.getJSONSetting(SETTING_KEY, storedSchema) ?? v.parse(storedSchema, {});

export function getSpeakerSettings(): SpeakerSettings {
  const { token: _token, ...settings } = readStored();
  return settings;
}

export function hasSpeakerToken() {
  return readStored().token !== "";
}

export function getSpeakerToken() {
  return decryptWithKey(readStored().token, getSettingsEncryptionKey()) ?? "";
}

export type SpeakerSettingsUpdate = Partial<SpeakerSettings> & { token?: string };

export function saveSpeakerSettings(update: SpeakerSettingsUpdate) {
  const current = readStored();
  const { token, ...rest } = update;
  // A token belongs to the address it was saved for, so it never follows a new one.
  const moved = !!current.haUrl && rest.haUrl !== undefined && rest.haUrl !== current.haUrl;
  const next: Stored = { ...current, ...rest, token: moved ? "" : current.token };
  if (token !== undefined) {
    next.token = encryptWithKey(token, getSettingsEncryptionKey()) ?? "";
  }
  dbOps.setJSONSetting(SETTING_KEY, next);
}
