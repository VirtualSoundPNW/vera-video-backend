/**
 * Prebuilt full-catalog responses, kept in KV.
 *
 * A full GET /catalog used to read every active row (~5.6K) from D1 and spend
 * ~45 ms of CPU decoding and serializing ~3 MB of JSON, on every request:
 * 4-5x the free plan's nominal 10 ms, measured with `wrangler tail`, and an
 * unauthenticated way to spend the daily D1 read allowance. The catalog only
 * changes when a cron job (or a migration) writes to it, so the cron jobs
 * build the response once per catalog version and store it here. Requests
 * stream the stored value untouched, which costs one KV read and almost no
 * CPU.
 *
 * Snapshots are keyed by catalog version, so a request can only ever get the
 * snapshot that matches the live version, never a stale one. When there is
 * none (the catalog changed and no cron run has published it yet, e.g. right
 * after a data migration), the request builds the response from D1 as before.
 * Requests never write: KV allows 1,000 writes a day on the free plan, and a
 * request path that wrote could be driven to use them up. The cron jobs write
 * at most twice per version per day.
 */

import * as db from "./db";
import type { CatalogResponse } from "./types";

const KEY_PREFIX = "catalog/full/";

/**
 * Snapshots expire on their own, so superseded versions don't pile up (each
 * is ~3 MB against the free plan's 1 GB). A snapshot that is still current is
 * rewritten once it is older than REPUBLISH_AFTER_MS, which renews its TTL
 * well before it would expire.
 */
const SNAPSHOT_TTL_SECONDS = 24 * 3600;
const REPUBLISH_AFTER_MS = 12 * 3600 * 1000;

interface SnapshotMetadata {
  builtAt: string;
}

function keyFor(version: string): string {
  return KEY_PREFIX + version;
}

/** The full-catalog response body, built from D1, and the version it reflects. */
export async function buildFullCatalogBody(d1: D1Database): Promise<{ body: string; version: string | null }> {
  const full = await db.fullCatalog(d1);
  // A full catalog's cursor is the catalog version read with the rows, so the
  // next delta covers everything since this snapshot.
  const response: CatalogResponse = {
    generatedAt: new Date().toISOString(),
    cursor: full.version,
    delta: false,
    hasMore: false,
    count: full.videos.length,
    videos: full.videos,
  };
  return { body: JSON.stringify(response), version: full.version };
}

/** The stored response for exactly `version`, as a stream to pass straight through; null when there is none. */
export async function snapshotFor(kv: KVNamespace, version: string): Promise<ReadableStream | null> {
  return kv.get(keyFor(version), "stream");
}

/**
 * Store the current catalog's response if it isn't stored already (or its
 * copy is due for renewal). Returns whether a snapshot was written. Run after
 * every cron job: they are the only regular writers of the catalog.
 */
export async function publishCatalogSnapshot(env: Env, now = Date.now()): Promise<boolean> {
  const version = await db.catalogVersion(env.DB);
  if (!version) return false;

  const existing = await env.CATALOG_SNAPSHOTS.getWithMetadata<SnapshotMetadata>(keyFor(version), "stream");
  if (existing.value) {
    // Only the metadata was needed; release the body.
    await existing.value.cancel();
    const builtAt = Date.parse(existing.metadata?.builtAt ?? "");
    if (now - builtAt < REPUBLISH_AFTER_MS) return false;
  }

  const { body, version: built } = await buildFullCatalogBody(env.DB);
  if (!built) return false;
  // Keyed by the version the rows were read at, which is the one in the body,
  // even if a write slipped in after the version check above.
  const metadata: SnapshotMetadata = { builtAt: new Date(now).toISOString() };
  await env.CATALOG_SNAPSHOTS.put(keyFor(built), body, { expirationTtl: SNAPSHOT_TTL_SECONDS, metadata });
  return true;
}
