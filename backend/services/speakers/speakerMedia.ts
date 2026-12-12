import { getSpeakerSettings } from "./speakerSettings.ts";
import { signMediaPath } from "./signedUrl.ts";
import type { SpeakerMediaUrls } from "./speakerTypes.ts";

const baseUrl = () => getSpeakerSettings().externalBaseUrl.replace(/\/+$/, "");

export const settingsMediaUrls: SpeakerMediaUrls = {
  url(path, userId) {
    const base = baseUrl();
    const signed = base ? signMediaPath(path, userId) : null;
    return signed ? `${base}${signed}` : null;
  },
  unavailableReason() {
    return baseUrl() ? null : "Set the address speakers use to reach Aurral in Settings, Speakers";
  },
};
