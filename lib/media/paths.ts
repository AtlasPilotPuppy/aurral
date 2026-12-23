export type MediaKind = "station";

const STREAM = /^(?:\/api)?\/media\/stream\/(station)\/(\d+)$/i;

export const stationStreamPath = (id: number) => `/media/stream/station/${id}`;

// The stream path is what says a queue item is not a Library track: every queue keeps it.
export function mediaKindOfSource(source: string | null | undefined): MediaKind | null {
  if (!source) return null;
  try {
    const { pathname } = new URL(source, "http://aurral.invalid");
    return STREAM.test(pathname.slice(Math.max(pathname.indexOf("/media/stream/"), 0)))
      ? "station"
      : null;
  } catch {
    return null;
  }
}
