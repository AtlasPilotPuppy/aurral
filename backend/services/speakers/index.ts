import type { ConnectSender, PlayerConnectRegistry } from "../playerConnectService.ts";
import { settingsMediaUrls } from "./speakerMedia.ts";
import { playEventRecorder } from "./speakerPlayRecorder.ts";
import { SpeakerHost } from "./speakerHost.ts";

export function createSpeakerHost(registry: PlayerConnectRegistry, send: ConnectSender) {
  return new SpeakerHost({ registry, send, media: settingsMediaUrls, recorder: playEventRecorder });
}
