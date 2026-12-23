import { hc } from "hono/client";
import type media from "../../../../../backend/routes/media.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const mediaClient = hc<typeof media>(API_BASE_URL, { fetch: apiFetch }).media;
