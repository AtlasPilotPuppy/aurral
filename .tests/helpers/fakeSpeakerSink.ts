import type {
  SinkControl,
  SinkEnqueue,
  SinkSnapshot,
  SpeakerMedia,
  SpeakerSink,
} from "../../backend/services/speakers/speakerTypes.ts";

export type SinkCall =
  | { type: "load"; items: SpeakerMedia[]; mode: SinkEnqueue }
  | { type: "control"; action: SinkControl };

export function fakeSpeakerSink(id = "kitchen", name = "Kitchen") {
  let snapshot: SinkSnapshot = {
    available: true,
    status: "idle",
    mediaPath: null,
    position: 0,
    positionAt: Date.now(),
    duration: 0,
    volume: 0.5,
    muted: false,
    repeat: "off",
  };
  const listeners = new Set<() => void>();
  const calls: SinkCall[] = [];
  let failure: string | null = null;
  const gates: Array<() => void> = [];
  let holdControl = false;

  const sink: SpeakerSink = {
    id,
    name,
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async load(items, mode) {
      calls.push({ type: "load", items, mode });
      if (failure) throw new Error(failure);
    },
    async control(action) {
      calls.push({ type: "control", action });
      if (holdControl) await new Promise<void>((resolve) => gates.push(resolve));
    },
  };

  return {
    sink,
    calls,
    set(patch: Partial<SinkSnapshot>) {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    },
    failLoads(message: string | null) {
      failure = message;
    },
    holdControls(hold: boolean) {
      holdControl = hold;
      if (!hold) while (gates.length) gates.shift()?.();
    },
    release() {
      gates.shift()?.();
    },
    loads: () => calls.flatMap((call) => (call.type === "load" ? [call] : [])),
    controls: () => calls.flatMap((call) => (call.type === "control" ? [call.action] : [])),
    listenerCount: () => listeners.size,
  };
}
