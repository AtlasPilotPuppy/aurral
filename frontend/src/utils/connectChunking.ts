import {
  MAX_CONNECT_QUEUE_ENTRIES,
  type ConnectCommand,
  type ConnectCommandOutcome,
  type ConnectQueueSource,
  type ConnectTrack,
  type ConnectTransferPayload,
} from "../../../lib/playerConnect.ts";
import { shuffle } from "../../../lib/shuffle.ts";
import {
  CONNECT_QUEUE_LOOK_BEHIND,
  fitsCommandBudget,
  windowPlaybackOrder,
} from "./connectDevice.ts";

export type TrackCommand = Extract<
  ConnectCommand,
  { type: "play_queue" | "queue_next" | "add_to_queue" }
>;

export type TransferPlan = { first: ConnectTransferPayload; rest: ConnectTrack[][] };

type Source = ConnectQueueSource | null | undefined;

const addCommand =
  (source?: Source) =>
  (tracks: ConnectTrack[]): ConnectCommand => ({ type: "add_to_queue", tracks, source });

function largestFitting(limit: number, fits: (count: number) => boolean) {
  let low = 0;
  let high = Math.min(limit, MAX_CONNECT_QUEUE_ENTRIES);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

function chunked(tracks: ConnectTrack[], asCommand: (tracks: ConnectTrack[]) => ConnectCommand) {
  const chunks: ConnectTrack[][] = [];
  for (let at = 0; at < tracks.length;) {
    const rest = tracks.slice(at);
    const count = largestFitting(rest.length, (n) =>
      fitsCommandBudget(asCommand(rest.slice(0, n))),
    );
    if (count === 0) return null;
    chunks.push(rest.slice(0, count));
    at += count;
  }
  return chunks;
}

function indexOfStart(tracks: ConnectTrack[], startTrackId: string | number | null | undefined) {
  if (startTrackId === null || startTrackId === undefined) return -1;
  const wanted = String(startTrackId);
  return tracks.findIndex(
    (track) => track.id === wanted || String(track.libraryTrackId ?? "") === wanted,
  );
}

function orderedForPlay(command: Extract<TrackCommand, { type: "play_queue" }>) {
  const at = Math.max(0, indexOfStart(command.tracks, command.startTrackId));
  if (!command.shuffle) return command.tracks.slice(Math.max(0, at - CONNECT_QUEUE_LOOK_BEHIND));
  const first = command.startTrackId == null ? null : command.tracks[at];
  const rest = shuffle(first ? command.tracks.filter((track) => track !== first) : command.tracks);
  return first ? [first, ...rest] : rest;
}

function planPlayQueue(command: Extract<TrackCommand, { type: "play_queue" }>) {
  const tracks = orderedForPlay(command);
  const head = largestFitting(tracks.length, (n) =>
    fitsCommandBudget({ ...command, tracks: tracks.slice(0, n) }),
  );
  const first = tracks.slice(0, head);
  const startMissing =
    command.startTrackId != null && indexOfStart(first, command.startTrackId) < 0;
  if (head === 0 || startMissing) return null;
  const rest = chunked(tracks.slice(head), addCommand());
  return rest && [{ ...command, tracks: first }, ...rest.map(addCommand())];
}

function planQueueNext(command: Extract<TrackCommand, { type: "queue_next" }>, idle: boolean) {
  const asNext = (tracks: ConnectTrack[]): ConnectCommand => ({ ...command, tracks });
  if (!idle) {
    const chunks = chunked(command.tracks, asNext);
    return chunks && chunks.reverse().map(asNext);
  }
  const head = largestFitting(command.tracks.length, (n) =>
    fitsCommandBudget(asNext(command.tracks.slice(0, n))),
  );
  const rest = chunked(command.tracks.slice(head), addCommand(command.source));
  if (head === 0 || !rest) return null;
  return [asNext(command.tracks.slice(0, head)), ...rest.map(addCommand(command.source))];
}

export function planTrackCommand(
  command: TrackCommand,
  options: { idle: boolean },
): ConnectCommand[] | null {
  if (fitsCommandBudget(command)) return [command];
  if (command.type === "play_queue") return planPlayQueue(command);
  if (command.type === "queue_next") return planQueueNext(command, options.idle);
  const chunks = chunked(command.tracks, addCommand(command.source));
  return chunks && chunks.map(addCommand(command.source));
}

export function planTransfer(snapshot: ConnectTransferPayload): TransferPlan | null {
  if (fitsCommandBudget({ type: "transfer_in", snapshot })) return { first: snapshot, rest: [] };
  const order = snapshot.playbackOrder;
  const windowOf = (limit: number) => {
    const windowed = windowPlaybackOrder(snapshot.queue, order, snapshot.currentIndex, limit);
    if (!windowed) return null;
    const { start, ...window } = windowed;
    return { start, payload: { ...snapshot, ...window } };
  };
  const count = largestFitting(order.length, (n) => {
    const windowed = windowOf(n);
    return (
      windowed !== null && fitsCommandBudget({ type: "transfer_in", snapshot: windowed.payload })
    );
  });
  const windowed = windowOf(count);
  if (count === 0 || !windowed) return null;
  const tail = order.slice(windowed.start + count).flatMap((index) => snapshot.queue[index] ?? []);
  const rest = chunked(tail, addCommand());
  return rest && { first: windowed.payload, rest };
}

export async function runCommandPlan(
  send: (command: ConnectCommand) => Promise<ConnectCommandOutcome>,
  plan: ConnectCommand[],
): Promise<ConnectCommandOutcome> {
  let outcome: ConnectCommandOutcome = { ok: true };
  for (const command of plan) {
    outcome = await send(command);
    if (!outcome.ok) return outcome;
  }
  return outcome;
}
