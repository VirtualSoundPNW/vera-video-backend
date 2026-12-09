/** Shared domain types for the Vera-Video catalog. */

export type VideoStatus = "active" | "removed" | "rejected";
export type ChannelPolicy = "allow" | "block" | "neutral";
export type OverrideAction = "include" | "exclude";
export type SourceKind = "search" | "channel_uploads";
export type CrawlKind = "discovery" | "refresh";

/** A video as discovered from YouTube, before it is scored or stored. */
export interface Candidate {
  videoId: string;
  title: string;
  description: string;
  channelId: string;
  channelTitle: string;
  publishedAt: string;
  thumbnailUrl: string | null;
  tags: string[];
}

/** A stored catalog row. */
export interface VideoRow {
  video_id: string;
  title: string;
  description: string;
  channel_id: string;
  channel_title: string;
  published_at: string;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  tags: string;
  score: number;
  status: VideoStatus;
  first_seen: string;
  last_seen: string;
  updated_at: string;
  checked_at: string | null;
}

/** One crawl_log row: a single crawl run, for /stats and the status page's error list. */
export interface CrawlLogRow {
  id: number;
  kind: CrawlKind;
  source_id: number | null;
  started_at: string;
  finished_at: string | null;
  api_units: number;
  fetched: number;
  kept: number;
  rejected: number;
  added: number;
  removed: number;
  error: string | null;
}

export interface SourceRow {
  id: number;
  kind: SourceKind;
  value: string;
  label: string;
  enabled: number;
  page_token: string | null;
  last_crawled_at: string | null;
  /** When the source first reached its last page; from then on only page 1 is crawled. */
  backfilled_at: string | null;
}

/** The catalog entry shape served to the Android app. */
export interface CatalogVideo {
  videoId: string;
  title: string;
  description: string;
  channelId: string;
  channelTitle: string;
  publishedAt: string;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  tags: string[];
  status: VideoStatus;
  updatedAt: string;
}

export interface CatalogResponse {
  /** Server time the response was generated (ISO 8601). */
  generatedAt: string;
  /**
   * Pass back as ?since= for the next delta. For a full catalog, the catalog
   * version it was read at; for a delta, the last returned row's updated_at.
   * Null only for an empty catalog.
   */
  cursor: string | null;
  /** True when this response is a delta rather than the full catalog. */
  delta: boolean;
  /**
   * A delta page filled up and more changes remain past `cursor`: sync again
   * right away. Always false for a full catalog, which is never truncated.
   */
  hasMore: boolean;
  count: number;
  videos: CatalogVideo[];
}
