import * as v from "valibot";
import {
  CONNECT_COMMAND_RATE_MAX,
  CONNECT_COMMAND_RATE_WINDOW_MS,
  type ConnectCommand,
  type ConnectCommandOutcome,
  type ConnectDeviceSummary,
  type PlayerConnectChannelPayload,
} from "../../../lib/playerConnect.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import {
  connectMessageSchema,
  type ConnectSender,
  type PlayerConnectRegistry,
} from "../playerConnectService.ts";
import { HostedDevice, START_DEADLINE_MS } from "./hostedDevice.ts";
import { COMMAND_HANDLERS, type CommandContext, type CommandHandlers } from "./speakerCommands.ts";
import type { PlayRecorder, SpeakerMediaUrls, SpeakerSink } from "./speakerTypes.ts";

const DEFAULT_SAMPLE_MS = 5000;

type Registry = Pick<PlayerConnectRegistry, "sessions" | "handleMessage" | "resendRosterForClient">;

export type SpeakerHostOptions = {
  registry: Registry;
  send: ConnectSender;
  media: SpeakerMediaUrls;
  recorder: PlayRecorder;
  now?: () => number;
  sampleMs?: number;
};

type Attachment = { deviceId: string; userId: number };

function dispatch<K extends ConnectCommand["type"]>(
  handlers: CommandHandlers,
  device: HostedDevice,
  context: CommandContext,
  command: Extract<ConnectCommand, { type: K }>,
) {
  const handler: CommandHandlers[K] = handlers[command.type];
  return handler(device, context, command);
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class SpeakerHost {
  private readonly devices = new Map<string, HostedDevice>();
  private readonly groups = new Map<string, SpeakerSink[]>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly samplers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly startTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly attached = new Map<string, Attachment>();
  private readonly needsFull = new Set<string>();
  private readonly sentRevision = new Map<string, number>();
  private readonly rosterKeys = new Map<string, string>();
  private readonly rate = new Map<string, number[]>();
  private readonly options: SpeakerHostOptions;
  private readonly now: () => number;
  private readonly sampleMs: number;

  constructor(options: SpeakerHostOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.sampleMs = options.sampleMs ?? DEFAULT_SAMPLE_MS;
  }

  roster(): ConnectDeviceSummary[] {
    const now = this.now();
    return [...this.devices.values()].map((device) => device.summary(now));
  }

  decorate(payload: PlayerConnectChannelPayload): PlayerConnectChannelPayload {
    if (payload.type !== "player_roster" || this.devices.size === 0) return payload;
    return { ...payload, devices: [...payload.devices, ...this.roster()] };
  }

  // Each source of speakers replaces only its own.
  setSinks(sinks: SpeakerSink[], group = "home-assistant") {
    this.groups.set(group, sinks);
    const all = [...this.groups.values()].flat();
    const wanted = new Map(all.map((sink) => [`speaker:${sink.id}`, sink]));
    for (const [clientId, device] of this.devices) {
      if (wanted.get(clientId) !== device.sink) this.removeDevice(clientId);
    }
    for (const [clientId, sink] of wanted) {
      if (this.devices.has(clientId)) continue;
      const device = new HostedDevice(sink);
      this.devices.set(clientId, device);
      this.sentRevision.set(clientId, device.revision);
      this.subscriptions.set(
        clientId,
        sink.subscribe(() => this.onSinkChange(device)),
      );
    }
    this.notifyRoster();
  }

  close() {
    for (const group of this.groups.keys()) this.setSinks([], group);
  }

  handleMessage(clientId: string, userId: number | null, raw: unknown): boolean {
    if (this.devices.size === 0 || userId === null || !Number.isFinite(userId)) return false;
    if (!isRecord(raw) || (raw.type !== "player_attach" && raw.type !== "player_command")) {
      return false;
    }
    const parsed = v.safeParse(connectMessageSchema, raw);
    if (!parsed.success) return false;
    const message = parsed.output;
    if (message.type === "player_attach") {
      return this.attach(clientId, userId, message.targetClientId);
    }
    if (message.type === "player_command") {
      return this.command(clientId, userId, message);
    }
    return false;
  }

  private isLive(clientId: string, userId: number) {
    return this.options.registry.sessions.get(clientId)?.userId === userId;
  }

  private attach(clientId: string, userId: number, target: string | null) {
    this.attached.delete(clientId);
    this.needsFull.delete(clientId);
    const device = target === null ? undefined : this.devices.get(target);
    if (!device) return false;
    if (!this.isLive(clientId, userId)) return true;
    this.options.registry.handleMessage(clientId, userId, {
      type: "player_attach",
      targetClientId: null,
    });
    this.attached.set(clientId, { deviceId: device.clientId, userId });
    this.sendState(clientId, device, true);
    return true;
  }

  private command(
    clientId: string,
    userId: number,
    message: { requestId: string; targetClientId: string; command: ConnectCommand },
  ) {
    const device = this.devices.get(message.targetClientId);
    if (!device) return false;
    if (!this.isLive(clientId, userId)) return true;
    const reply = (outcome: ConnectCommandOutcome) =>
      this.options.send(clientId, {
        type: "player_command_result",
        requestId: message.requestId,
        fromClientId: device.clientId,
        ...outcome,
      });
    const now = this.now();
    if (!this.allowCommand(clientId, now)) {
      reply({ ok: false, error: "Too many playback commands" });
    } else if (!device.sink.snapshot().available) {
      reply({ ok: false, error: `${device.sink.name} is unavailable` });
    } else {
      void this.execute(device, userId, message.command, now).then(reply);
    }
    return true;
  }

  private allowCommand(clientId: string, now: number) {
    if (this.rate.size > 64) {
      for (const [id, times] of this.rate) {
        if ((times.at(-1) ?? 0) <= now - CONNECT_COMMAND_RATE_WINDOW_MS) this.rate.delete(id);
      }
    }
    const recent = (this.rate.get(clientId) ?? []).filter(
      (at) => at > now - CONNECT_COMMAND_RATE_WINDOW_MS,
    );
    const allowed = recent.length < CONNECT_COMMAND_RATE_MAX;
    if (allowed) recent.push(now);
    this.rate.set(clientId, recent);
    return allowed;
  }

  private async execute(
    device: HostedDevice,
    userId: number,
    command: ConnectCommand,
    now: number,
  ): Promise<ConnectCommandOutcome> {
    const context: CommandContext = {
      userId,
      now,
      media: this.options.media,
      background: (target, work) => this.background(target, work),
    };
    try {
      const outcome = await dispatch(COMMAND_HANDLERS, device, context, command);
      if (outcome.ok) this.afterCommand(device);
      return outcome;
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  private afterCommand(device: HostedDevice) {
    this.armStartTimer(device);
    this.publish(device);
    this.refreshRoster(device);
  }

  private background(device: HostedDevice, work: Promise<void>) {
    work.catch((error: unknown) => {
      device.fail(`${device.sink.name}: ${messageOf(error)}`);
      this.publish(device);
      this.refreshRoster(device);
    });
  }

  private armStartTimer(device: HostedDevice) {
    const existing = this.startTimers.get(device.clientId);
    if (existing) clearTimeout(existing);
    if (device.startDeadline === 0) return;
    const timer = setTimeout(() => {
      this.startTimers.delete(device.clientId);
      if (device.startDeadline === 0 || device.startDeadline > this.now()) return;
      device.fail(`${device.sink.name} did not start playing`);
      this.publish(device);
      this.refreshRoster(device);
    }, START_DEADLINE_MS + 50);
    timer.unref();
    this.startTimers.set(device.clientId, timer);
  }

  private onSinkChange(device: HostedDevice) {
    const snapshot = device.sink.snapshot();
    device.observe(snapshot, this.now(), this.options.recorder);
    const afterStart = device.takeAfterStart(snapshot);
    if (afterStart) {
      this.background(
        device,
        (async () => {
          if (afterStart.seek !== null) {
            await device.sink.control({ type: "seek", seconds: afterStart.seek });
          }
          if (afterStart.pause) await device.sink.control({ type: "pause" });
        })(),
      );
    }
    this.syncSampler(device, snapshot.status === "playing");
    this.publish(device);
    this.refreshRoster(device);
  }

  private syncSampler(device: HostedDevice, playing: boolean) {
    const existing = this.samplers.get(device.clientId);
    if (!playing) {
      if (existing) clearInterval(existing);
      this.samplers.delete(device.clientId);
      return;
    }
    if (existing) return;
    const timer = setInterval(() => {
      device.observe(device.sink.snapshot(), this.now(), this.options.recorder);
    }, this.sampleMs);
    timer.unref();
    this.samplers.set(device.clientId, timer);
  }

  private sendState(clientId: string, device: HostedDevice, includeQueue: boolean) {
    const delivered = this.options.send(clientId, {
      type: "player_state",
      fromClientId: device.clientId,
      state: device.state(this.now(), includeQueue),
    });
    if (!includeQueue) return;
    if (delivered) this.needsFull.delete(clientId);
    else this.needsFull.add(clientId);
  }

  private publish(device: HostedDevice) {
    const revisionChanged = this.sentRevision.get(device.clientId) !== device.revision;
    for (const [clientId, peer] of this.attached) {
      if (peer.deviceId !== device.clientId) continue;
      if (!this.isLive(clientId, peer.userId)) {
        this.attached.delete(clientId);
        this.needsFull.delete(clientId);
        continue;
      }
      this.sendState(clientId, device, revisionChanged || this.needsFull.has(clientId));
    }
    this.sentRevision.set(device.clientId, device.revision);
  }

  private refreshRoster(device: HostedDevice) {
    const key = JSON.stringify(device.summary(0));
    if (this.rosterKeys.get(device.clientId) === key) return;
    this.rosterKeys.set(device.clientId, key);
    this.notifyRoster();
  }

  private notifyRoster() {
    for (const [clientId, session] of this.options.registry.sessions) {
      this.options.registry.resendRosterForClient(clientId, session.userId);
    }
  }

  private removeDevice(clientId: string) {
    const device = this.devices.get(clientId);
    if (!device) return;
    this.subscriptions.get(clientId)?.();
    this.subscriptions.delete(clientId);
    const sampler = this.samplers.get(clientId);
    if (sampler) clearInterval(sampler);
    this.samplers.delete(clientId);
    const startTimer = this.startTimers.get(clientId);
    if (startTimer) clearTimeout(startTimer);
    this.startTimers.delete(clientId);
    for (const [peerId, peer] of this.attached) {
      if (peer.deviceId !== clientId) continue;
      this.attached.delete(peerId);
      this.needsFull.delete(peerId);
      this.options.send(peerId, {
        type: "player_detached",
        targetClientId: clientId,
        reason: "offline",
      });
    }
    this.devices.delete(clientId);
    this.sentRevision.delete(clientId);
    this.rosterKeys.delete(clientId);
  }
}
