import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import StatePanel from "../components/StatePanel";
import TooltipButton from "../components/TooltipButton";
import { Heart, Pause, Play, Radio } from "../components/icons";
import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import { useToast } from "../contexts/ToastContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { mediaClient } from "../utils/api/clients/media.ts";
import { stationDetail, stationTrack, type Station } from "./stationTrack.ts";
import "./stations.css";

const FAVORITES_KEY = ["media", "stations", "favorites"];
const searchKey = (query: string) => ["media", "stations", "search", query];

function StationList({ label, stations }: { label: string; stations: Station[] }) {
  const { currentTrack, isPlaying, playTrack, togglePlayPause } = useAudioQueue();
  const { addToast } = useToast();
  const client = useQueryClient();
  const favorite = useMutation({
    mutationFn: async (station: Station) => {
      const route = mediaClient.stations[":id"].favorite;
      const param = { id: String(station.id) };
      if (station.favorite) await parseResponse(route.$delete({ param }));
      else await parseResponse(route.$put({ param }));
    },
    onSuccess: () => client.invalidateQueries({ queryKey: FAVORITES_KEY }),
    onError: () => addToast("Couldn't update your stations.", "error"),
  });

  return (
    <ul className="stations-list" aria-label={label}>
      {stations.map((station) => {
        const current = currentTrack?.id === `station:${station.id}`;
        const playing = current && isPlaying;
        return (
          <li key={station.id} className={current ? "is-current" : undefined}>
            <TooltipButton
              className="btn btn-secondary stations-list__play"
              label={`${playing ? "Pause" : "Play"} ${station.name}`}
              onClick={() => {
                if (current) togglePlayPause();
                else playTrack(stationTrack(station), { queue: stations.map(stationTrack) });
              }}
            >
              {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </TooltipButton>
            <div className="stations-list__copy">
              <span className="stations-list__name">{station.name}</span>
              <span className="stations-list__detail">{stationDetail(station)}</span>
            </div>
            <TooltipButton
              className="btn btn-secondary stations-list__favorite"
              aria-pressed={station.favorite}
              label={`Favorite ${station.name}`}
              disabled={favorite.isPending}
              onClick={() => favorite.mutate(station)}
            >
              <Heart aria-hidden="true" fill={station.favorite ? "currentColor" : "none"} />
            </TooltipButton>
          </li>
        );
      })}
    </ul>
  );
}

function AddByAddress() {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const { addToast } = useToast();
  const client = useQueryClient();
  const add = useMutation({
    mutationFn: () => parseResponse(mediaClient.stations.$post({ json: { url, name } })),
    onSuccess: () => {
      setUrl("");
      setName("");
      return client.invalidateQueries({ queryKey: FAVORITES_KEY });
    },
    onError: () => addToast("Couldn't add that station. Check the address.", "error"),
  });

  return (
    <details className="stations-add">
      <summary>Add a station by its stream address</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          add.mutate();
        }}
      >
        <input
          className="input"
          aria-label="Station name"
          placeholder="Name"
          value={name}
          required
          onChange={(event) => setName(event.target.value)}
        />
        <input
          className="input"
          type="url"
          aria-label="Stream address"
          placeholder="https://example.org/stream.mp3"
          value={url}
          required
          onChange={(event) => setUrl(event.target.value)}
        />
        <button type="submit" className="btn btn-primary" disabled={add.isPending}>
          Add
        </button>
      </form>
    </details>
  );
}

function SavedStations({
  saved,
  state,
}: {
  saved: Station[];
  state: { isError: boolean; isSuccess: boolean; refetch: () => unknown };
}) {
  if (state.isError) {
    return <StatePanel role="alert" title="Couldn't load your stations" onRetry={state.refetch} />;
  }
  if (saved.length > 0) return <StationList label="Your stations" stations={saved} />;
  if (!state.isSuccess) return null;
  return (
    <StatePanel
      icon={<Radio />}
      title="No stations yet"
      message="Search above and favorite the ones you like."
    />
  );
}

export default function StationsPage() {
  useDocumentTitle("Stations");
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const favorites = useQuery({
    queryKey: FAVORITES_KEY,
    queryFn: () => parseResponse(mediaClient.stations.$get()),
  });
  const results = useQuery({
    queryKey: searchKey(query),
    queryFn: () => parseResponse(mediaClient.stations.search.$get({ query: { q: query } })),
    enabled: query.length >= 2,
    staleTime: 5 * 60_000,
  });
  const saved = favorites.data && "favorites" in favorites.data ? favorites.data.favorites : [];
  const found = results.data && "stations" in results.data ? results.data.stations : null;
  const savedIds = new Set(saved.map((station) => station.id));

  const search = (event: FormEvent) => {
    event.preventDefault();
    setQuery(text.trim());
  };

  return (
    <div className="library-page native-library-page playlist-page">
      <header className="native-library-header">
        <div className="native-library-title-row">
          <div className="native-library-title">
            <h1 className="page-title">Stations</h1>
          </div>
        </div>
      </header>

      <form className="stations-search" role="search" onSubmit={search}>
        <input
          className="input"
          type="search"
          aria-label="Search for a radio station"
          placeholder="Search by station name"
          value={text}
          minLength={2}
          maxLength={80}
          onChange={(event) => setText(event.target.value)}
        />
        <button type="submit" className="btn btn-primary">
          Search
        </button>
      </form>

      {results.isError ? (
        <StatePanel
          role="alert"
          title="Couldn't search for stations"
          message="The station directory didn't answer."
          onRetry={() => results.refetch()}
        />
      ) : null}
      {results.isFetching ? <p role="status">Searching…</p> : null}
      {found ? (
        <section>
          <h2 className="stations-heading">Results</h2>
          {found.length > 0 ? (
            <StationList
              label="Search results"
              stations={found.map((station) => ({
                ...station,
                favorite: savedIds.has(station.id),
              }))}
            />
          ) : (
            <StatePanel title="No stations found" message="Try a shorter name." />
          )}
        </section>
      ) : null}

      <section>
        <h2 className="stations-heading">Your stations</h2>
        <SavedStations saved={saved} state={favorites} />
      </section>

      <AddByAddress />
    </div>
  );
}
