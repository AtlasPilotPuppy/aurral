// What Aurral and a speaker player say to each other. The player keeps its own copy.
import * as v from "valibot";
import type { SinkControl, SinkEnqueue, SpeakerMedia } from "./speakerTypes.ts";

// Aurral to the player. Every request is answered with a reply.
export type PlayerRequest =
  | { type: "load"; id: string; mode: SinkEnqueue; items: SpeakerMedia[] }
  | { type: "control"; id: string; action: SinkControl };

const snapshotSchema = v.object({
  available: v.boolean(),
  status: v.picklist(["playing", "buffering", "paused", "idle"]),
  mediaPath: v.nullable(v.string()),
  position: v.number(),
  duration: v.number(),
  volume: v.nullable(v.number()),
  muted: v.boolean(),
  repeat: v.nullable(v.picklist(["off", "all", "one"])),
  // Why the player couldn't play something, until the next thing it is asked to play.
  error: v.optional(v.nullable(v.string())),
  media: v.optional(v.object({ title: v.string(), artist: v.string(), album: v.string() })),
});

export type PlayerSnapshot = v.InferOutput<typeof snapshotSchema>;

export const playerMessageSchema = v.variant("type", [
  v.object({
    type: v.literal("devices"),
    devices: v.array(
      v.object({
        id: v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,64}$/)),
        name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
      }),
    ),
  }),
  v.object({ type: v.literal("state"), id: v.string(), snapshot: snapshotSchema }),
  v.object({
    type: v.literal("reply"),
    requestId: v.string(),
    ok: v.boolean(),
    error: v.optional(v.string()),
  }),
]);
