import { listFavoriteStationLinks } from "./stations.ts";

export const subsonicStations = (userId: number | string | null | undefined) =>
  listFavoriteStationLinks(Number(userId)).map((station) => ({
    id: `station:${station.id}`,
    name: station.name,
    streamUrl: station.url,
    ...(station.homepage && { homePageUrl: station.homepage }),
  }));
