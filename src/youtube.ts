/**
 * Minimal YouTube Data API v3 client.
 *
 * Quota is the binding constraint (10,000 units/day by default). Costs are
 * published as QUOTA_COST so callers can bill themselves *before* awaiting:
 * YouTube charges for the request, not for a successful response, so a failed
 * call still spends units and must still be recorded.
 */

import type { Candidate } from "./types";

const API = "https://www.googleapis.com/youtube/v3";

/**
 * Per-call ceiling. A hung request would otherwise hold the invocation open
 * until the platform kills it, and the crawl_log row would never be finished.
 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The app is for a Seattle venue's audience, so a video region-blocked in the
 * US is unplayable for essentially every user.
 */
const AUDIENCE_REGION = "US";

/** Documented YouTube Data API v3 costs, in quota units per call. */
export const QUOTA_COST = {
  /** Expensive — use sparingly. */
  search: 100,
  /** Prefer whenever a channel is known. */
  playlistItems: 1,
  /** Up to 50 ids per call. */
  videos: 1,
} as const;

export class YouTubeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string
  ) {
    super(message);
    this.name = "YouTubeError";
  }

  /**
   * The machine-readable reason from Google's error envelope
   * (`error.errors[0].reason`, e.g. "quotaExceeded", "invalidPageToken",
   * "playlistNotFound"), or null when the body isn't that shape.
   */
  get reason(): string | null {
    try {
      const parsed = JSON.parse(this.body) as { error?: { errors?: Array<{ reason?: unknown }> } };
      const reason = parsed.error?.errors?.[0]?.reason;
      return typeof reason === "string" ? reason : null;
    } catch {
      return null;
    }
  }

  /** The project's daily quota is spent; every further call today fails the same way. */
  get quotaExceeded(): boolean {
    return this.status === 403 && (this.reason === "quotaExceeded" || this.reason === "dailyLimitExceeded");
  }
}

export interface Page {
  videoIds: string[];
  nextPageToken: string | null;
}

/** Full details for one video, from videos.list. */
export interface VideoDetails extends Candidate {
  durationSeconds: number | null;
  /** false when the owner has disabled embedding — unplayable in the app's IFrame player. */
  embeddable: boolean;
  privacyStatus: string;
  /** status.uploadStatus: "processed" normally; "deleted"/"failed"/"rejected" never play. */
  uploadStatus?: string;
  /** contentDetails.contentRating.ytRating === "ytAgeRestricted" — the embedded player refuses these. */
  ageRestricted?: boolean;
  /** Whether contentDetails.regionRestriction blocks AUDIENCE_REGION. */
  regionBlocked?: boolean;
}

/** uploadStatus values that mean the video will never play. */
const DEAD_UPLOAD_STATUSES = new Set(["deleted", "failed", "rejected"]);

/**
 * A video can still be returned by videos.list (it "exists") while being
 * unplayable in the app's embedded IFrame player: `private` videos return
 * metadata to the uploader's own key in some cases, embedding can be disabled
 * independently of visibility, age-restricted videos refuse to play embedded,
 * and a video can be region-blocked for the app's (US) audience. `unlisted`
 * is deliberately excluded — it plays fine embedded, it just doesn't show up
 * in search. Upcoming premieres/streams are also left alone: the embedded
 * player shows a countdown for them, not an error, and they become playable
 * on their own.
 */
export function isPlayable(
  video: Pick<VideoDetails, "embeddable" | "privacyStatus" | "uploadStatus" | "ageRestricted" | "regionBlocked">
): boolean {
  return (
    video.privacyStatus !== "private" &&
    video.embeddable !== false &&
    !DEAD_UPLOAD_STATUSES.has(video.uploadStatus ?? "") &&
    video.ageRestricted !== true &&
    video.regionBlocked !== true
  );
}

/** Whether a contentDetails.regionRestriction object blocks `region`. */
export function isRegionBlocked(
  restriction: { allowed?: unknown; blocked?: unknown } | undefined,
  region: string = AUDIENCE_REGION
): boolean {
  if (!restriction) return false;
  if (Array.isArray(restriction.allowed)) return !restriction.allowed.includes(region);
  if (Array.isArray(restriction.blocked)) return restriction.blocked.includes(region);
  return false;
}

/**
 * The parts of the API's responses this client reads. Everything is optional
 * and loosely typed (unknown where the value is used as an id): the response
 * is external input, so each field is checked where it is used.
 */
interface ListResponse<Item> {
  items?: Item[];
  nextPageToken?: string;
}
interface SearchItem {
  id?: { videoId?: unknown };
}
interface PlaylistItem {
  contentDetails?: { videoId?: unknown };
}
interface VideoItem {
  id?: unknown;
  snippet?: {
    title?: string;
    description?: string;
    channelId?: string;
    channelTitle?: string;
    publishedAt?: string;
    thumbnails?: Record<string, { url?: string }>;
    tags?: unknown;
  };
  contentDetails?: {
    duration?: string;
    contentRating?: { ytRating?: string };
    regionRestriction?: { allowed?: unknown; blocked?: unknown };
  };
  status?: { embeddable?: boolean; privacyStatus?: string; uploadStatus?: string };
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

async function call<Body>(path: string, params: Record<string, string>, apiKey: string): Promise<Body> {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  // The key rides in a header, not the query string, so it never shows up in
  // a logged or traced subrequest URL. Deliberately no retry here: YouTube
  // bills per request and callers charge QUOTA_COST once per call.
  const res = await fetch(url.toString(), {
    headers: { "X-Goog-Api-Key": apiKey },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new YouTubeError(`youtube ${path} failed: ${res.status}`, res.status, body.slice(0, 500));
  }
  return res.json<Body>();
}

/**
 * The uploads playlist of any channel is its id with the "UC" prefix swapped
 * for "UU". Deriving it avoids a channels.list call and is stable YouTube
 * behavior; if a non-UC id is passed we return null rather than guess.
 */
export function uploadsPlaylistId(channelId: string): string | null {
  return channelId.startsWith("UC") ? `UU${channelId.slice(2)}` : null;
}

/** Parse ISO 8601 durations as returned by contentDetails.duration (e.g. PT1H2M3S). */
export function parseDuration(iso: string): number | null {
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m) return null;
  const [, d, h, min, s] = m;
  return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(min ?? 0) * 60 + Number(s ?? 0);
}

function bestThumbnail(thumbnails: Record<string, { url?: string }> | undefined): string | null {
  if (!thumbnails) return null;
  for (const size of ["maxres", "standard", "high", "medium", "default"]) {
    const url = thumbnails[size]?.url;
    if (url) return url;
  }
  return null;
}

/** Discover video ids via search. Returns ids only; hydrate with fetchVideoDetails. */
export async function searchPage(
  query: string,
  pageToken: string | null,
  maxResults: number,
  apiKey: string
): Promise<Page> {
  const data = await call<ListResponse<SearchItem>>(
    "search",
    {
      part: "id",
      q: query,
      type: "video",
      maxResults: String(maxResults),
      order: "date",
      ...(pageToken ? { pageToken } : {}),
    },
    apiKey
  );

  const videoIds = (data.items ?? []).map((i) => i.id?.videoId).filter(isString);
  return { videoIds, nextPageToken: data.nextPageToken ?? null };
}

/** Discover video ids from a channel's uploads playlist. */
export async function playlistPage(
  playlistId: string,
  pageToken: string | null,
  maxResults: number,
  apiKey: string
): Promise<Page> {
  const data = await call<ListResponse<PlaylistItem>>(
    "playlistItems",
    {
      part: "contentDetails",
      playlistId,
      maxResults: String(maxResults),
      ...(pageToken ? { pageToken } : {}),
    },
    apiKey
  );

  const videoIds = (data.items ?? []).map((i) => i.contentDetails?.videoId).filter(isString);
  return { videoIds, nextPageToken: data.nextPageToken ?? null };
}

/**
 * Hydrate up to 50 ids into full details. Ids that come back missing are
 * deleted/private/region-blocked — callers treat absence as removal.
 */
export async function fetchVideoDetails(videoIds: string[], apiKey: string): Promise<VideoDetails[]> {
  if (videoIds.length === 0) return [];
  if (videoIds.length > 50) throw new Error("fetchVideoDetails accepts at most 50 ids per call");

  const data = await call<ListResponse<VideoItem>>(
    "videos",
    { part: "snippet,contentDetails,status", id: videoIds.join(",") },
    apiKey
  );

  // An item without a string id can't be matched to anything; drop it.
  return (data.items ?? []).flatMap((item): VideoDetails[] => {
    if (!isString(item.id)) return [];
    const snippet = item.snippet ?? {};
    const status = item.status ?? {};
    const contentDetails = item.contentDetails ?? {};
    return [{
      videoId: item.id,
      title: snippet.title ?? "",
      description: snippet.description ?? "",
      channelId: snippet.channelId ?? "",
      channelTitle: snippet.channelTitle ?? "",
      publishedAt: snippet.publishedAt ?? new Date(0).toISOString(),
      thumbnailUrl: bestThumbnail(snippet.thumbnails),
      tags: Array.isArray(snippet.tags) ? snippet.tags.filter(isString) : [],
      durationSeconds: contentDetails.duration ? parseDuration(contentDetails.duration) : null,
      embeddable: status.embeddable ?? true,
      privacyStatus: status.privacyStatus ?? "public",
      uploadStatus: status.uploadStatus ?? "processed",
      ageRestricted: contentDetails.contentRating?.ytRating === "ytAgeRestricted",
      regionBlocked: isRegionBlocked(contentDetails.regionRestriction),
    }];
  });
}
