import { hc } from "hono/client";
import type speakers from "../../../../../backend/routes/speakers.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const speakersClient = hc<typeof speakers>(API_BASE_URL, { fetch: apiFetch }).speakers;
