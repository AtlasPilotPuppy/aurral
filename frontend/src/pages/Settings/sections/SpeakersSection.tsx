import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferRequestType, type InferResponseType } from "hono/client";
import PillToggle from "../../../components/PillToggle";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { speakersQueryOptions } from "../../../queryOptions.ts";
import { speakersClient } from "../../../utils/api/clients/speakers.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { SettingsCommitInput } from "../components/SettingsField";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
} from "../SettingsLayout";

type SpeakersUpdate = InferRequestType<typeof speakersClient.$put>["json"];
type Player = InferResponseType<typeof speakersClient.players.$post, 200>["players"][number];

const STATUS_NOTES = {
  connecting: "Connecting to Home Assistant…",
  connected: "Connected to Home Assistant.",
  off: "",
  error: "",
} as const;

function StatusNote({
  status,
}: {
  status: { state: keyof typeof STATUS_NOTES; error: string | null };
}) {
  if (status.error) return <SettingsNote tone="error">{status.error}</SettingsNote>;
  const text = STATUS_NOTES[status.state];
  return text ? <SettingsNote>{text}</SettingsNote> : null;
}

const failureMessage = (error: unknown, fallback: string) => {
  const failure = readApiError(error);
  return failure.message || failure.text || fallback;
};

export function SpeakersSection() {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const ids = { enabled: useId(), url: useId(), token: useId(), base: useId() };
  const { data } = useQuery(speakersQueryOptions);
  const [players, setPlayers] = useState<Player[] | null>(null);

  const save = useMutation({
    mutationFn: (json: SpeakersUpdate) => parseResponse(speakersClient.$put({ json })),
    onSuccess: (next) => queryClient.setQueryData(queryKeys.speakers, next),
    onError: (error) => addToast(failureMessage(error, "Couldn't save speaker settings"), "error"),
  });
  const find = useMutation({
    mutationFn: () => parseResponse(speakersClient.players.$post({ json: {} })),
    onSuccess: (result) => setPlayers(result.players),
    onError: (error) => addToast(failureMessage(error, "Couldn't reach Home Assistant"), "error"),
  });

  if (!data) return <SettingsPage title="Speakers">{null}</SettingsPage>;

  const chosen = new Set(data.entities);
  const listed = players ?? [];
  const known = new Set(listed.map((player) => player.entityId));
  const rows = [
    ...listed,
    ...data.entities
      .filter((entityId) => !known.has(entityId))
      .map((entityId) => ({ entityId, name: entityId, state: "", musicAssistant: false })),
  ];
  const ready = data.haUrl !== "" && data.tokenSet;

  const toggleSpeaker = (entityId: string, on: boolean) => {
    const next = on ? [...chosen, entityId] : [...chosen].filter((entry) => entry !== entityId);
    save.mutate({ entities: next });
  };

  return (
    <SettingsPage title="Speakers">
      <SettingsGroup
        title="Home Assistant"
        note="Play your music on speakers around your home. Aurral's player becomes the remote, and Home Assistant with Music Assistant keeps them in sync. Off by default."
      >
        <SettingsRow
          label="Play on speakers"
          htmlFor={ids.enabled}
          help="Shows your speakers in the Devices menu for everyone on this server."
        >
          <PillToggle
            id={ids.enabled}
            checked={data.enabled}
            aria-label="Play on speakers"
            onChange={(event) => save.mutate({ enabled: event.target.checked })}
          />
        </SettingsRow>
        <SettingsRow
          label="Home Assistant address"
          htmlFor={ids.url}
          help="For example http://192.168.1.20:8123."
        >
          <SettingsCommitInput
            id={ids.url}
            inputMode="url"
            placeholder="http://homeassistant.local:8123"
            value={data.haUrl}
            onCommit={(haUrl) => save.mutate({ haUrl })}
          />
        </SettingsRow>
        <SettingsRow
          label="Access token"
          htmlFor={ids.token}
          help="A long-lived access token from a Home Assistant user. It stays on this server and is never shown again."
        >
          <SettingsCommitInput
            id={ids.token}
            type="password"
            autoComplete="off"
            placeholder={data.tokenSet ? "Saved. Paste a new token to replace it" : "Paste a token"}
            value=""
            onCommit={(token) => save.mutate({ token })}
          />
        </SettingsRow>
        <SettingsRow
          label="Aurral address for speakers"
          htmlFor={ids.base}
          help="How your speakers reach this server on your home network, for example http://192.168.1.20:3001. They fetch music from it directly."
        >
          <SettingsCommitInput
            id={ids.base}
            inputMode="url"
            placeholder="http://192.168.1.20:3001"
            value={data.externalBaseUrl}
            onCommit={(externalBaseUrl) => save.mutate({ externalBaseUrl })}
          />
        </SettingsRow>
        <StatusNote status={data.status} />
        {data.tokenSet ? (
          <SettingsActions>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => save.mutate({ token: "" })}
            >
              Remove saved token
            </button>
          </SettingsActions>
        ) : null}
      </SettingsGroup>
      <SettingsGroup
        title="Speakers"
        note="Pick the Music Assistant speakers and groups to show in the Devices menu."
        actions={
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!ready || find.isPending}
            onClick={() => find.mutate()}
          >
            {find.isPending ? "Looking…" : "Find speakers"}
          </button>
        }
      >
        {rows.length === 0 ? (
          <SettingsNote>
            {ready
              ? "Select Find speakers to list what Home Assistant has."
              : "Add the Home Assistant address and token first."}
          </SettingsNote>
        ) : (
          rows.map((player) => (
            <SettingsRow
              key={player.entityId}
              label={player.name}
              help={
                player.musicAssistant || player.state === ""
                  ? player.entityId
                  : `${player.entityId} · not from Music Assistant`
              }
            >
              <PillToggle
                checked={chosen.has(player.entityId)}
                aria-label={`Show ${player.name} in Devices`}
                onChange={(event) => toggleSpeaker(player.entityId, event.target.checked)}
              />
            </SettingsRow>
          ))
        )}
      </SettingsGroup>
      <SettingsGroup>
        <SettingsNote>
          Speakers play from a signed link that expires after twelve hours. Home Assistant can see
          these links and keeps them in its history.
        </SettingsNote>
      </SettingsGroup>
    </SettingsPage>
  );
}
