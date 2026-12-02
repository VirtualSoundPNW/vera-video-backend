import { describe, expect, it } from "vitest";
import { YouTubeError, isPlayable, isRegionBlocked, parseDuration, uploadsPlaylistId } from "../src/youtube";
import { pacificOffsetHours, quotaDayStart } from "../src/time";

describe("parseDuration", () => {
  it.each([
    ["PT3M42S", 222],
    ["PT1H2M3S", 3723],
    ["PT45S", 45],
    ["PT2H", 7200],
    ["P1DT2H", 93600],
    ["PT0S", 0],
  ])("parses %s", (iso, seconds) => {
    expect(parseDuration(iso)).toBe(seconds);
  });

  it("returns null for values it cannot parse rather than guessing", () => {
    expect(parseDuration("garbage")).toBeNull();
    expect(parseDuration("")).toBeNull();
  });
});

describe("uploadsPlaylistId", () => {
  it("derives the uploads playlist from a channel id", () => {
    expect(uploadsPlaylistId("UCabcdefghijklmnopqrstuv")).toBe("UUabcdefghijklmnopqrstuv");
  });

  it("returns null for a non-UC id instead of producing a bogus playlist", () => {
    expect(uploadsPlaylistId("HCabcdef")).toBeNull();
    expect(uploadsPlaylistId("")).toBeNull();
  });
});

describe("isPlayable", () => {
  it("accepts a normal public, embeddable video", () => {
    expect(isPlayable({ privacyStatus: "public", embeddable: true })).toBe(true);
  });

  it("accepts unlisted — it still plays embedded, it just isn't searchable", () => {
    expect(isPlayable({ privacyStatus: "unlisted", embeddable: true })).toBe(true);
  });

  it("rejects private", () => {
    expect(isPlayable({ privacyStatus: "private", embeddable: true })).toBe(false);
  });

  it("rejects embedding disabled", () => {
    expect(isPlayable({ privacyStatus: "public", embeddable: false })).toBe(false);
  });
});

describe("isPlayable — beyond privacy and embedding", () => {
  const base = { privacyStatus: "public", embeddable: true };

  it("rejects age-restricted videos, which the embedded player refuses", () => {
    expect(isPlayable({ ...base, ageRestricted: true })).toBe(false);
  });

  it("rejects videos blocked in the app's region", () => {
    expect(isPlayable({ ...base, regionBlocked: true })).toBe(false);
  });

  it.each(["deleted", "failed", "rejected"])("rejects uploadStatus=%s", (uploadStatus) => {
    expect(isPlayable({ ...base, uploadStatus })).toBe(false);
  });

  it("accepts processed and still-uploading videos", () => {
    expect(isPlayable({ ...base, uploadStatus: "processed" })).toBe(true);
    expect(isPlayable({ ...base, uploadStatus: "uploaded" })).toBe(true);
  });
});

describe("isRegionBlocked", () => {
  it("treats an allow-list without US as blocked", () => {
    expect(isRegionBlocked({ allowed: ["CA", "GB"] })).toBe(true);
    expect(isRegionBlocked({ allowed: ["US"] })).toBe(false);
  });

  it("treats a block-list containing US as blocked", () => {
    expect(isRegionBlocked({ blocked: ["US"] })).toBe(true);
    expect(isRegionBlocked({ blocked: ["DE"] })).toBe(false);
  });

  it("treats no restriction as playable", () => {
    expect(isRegionBlocked(undefined)).toBe(false);
  });
});

describe("YouTubeError", () => {
  it("reads the reason from Google's error envelope", () => {
    const body = JSON.stringify({ error: { errors: [{ reason: "quotaExceeded" }] } });
    const error = new YouTubeError("x", 403, body);
    expect(error.reason).toBe("quotaExceeded");
    expect(error.quotaExceeded).toBe(true);
  });

  it("copes with a body that isn't JSON", () => {
    const error = new YouTubeError("x", 403, "quota exceeded");
    expect(error.reason).toBeNull();
    expect(error.quotaExceeded).toBe(false);
  });
});

describe("quota day (midnight Pacific)", () => {
  it("knows the Pacific offset in winter and summer", () => {
    expect(pacificOffsetHours(new Date("2026-12-01T12:00:00Z"))).toBe(-8);
    expect(pacificOffsetHours(new Date("2026-07-01T12:00:00Z"))).toBe(-7);
  });

  it("starts the quota day at Pacific midnight, not UTC midnight", () => {
    // 05:00Z on Dec 1 is still Nov 30 in Seattle (21:00 PST).
    expect(quotaDayStart(new Date("2026-12-01T05:00:00Z"))).toBe("2026-11-30T08:00:00.000Z");
    expect(quotaDayStart(new Date("2026-07-01T12:00:00Z"))).toBe("2026-07-01T07:00:00.000Z");
  });

  it("uses the offset in force at midnight on a DST-switch day", () => {
    // DST ended at 09:00Z on 2026-11-01; that day's midnight was still PDT.
    expect(quotaDayStart(new Date("2026-11-01T20:00:00Z"))).toBe("2026-11-01T07:00:00.000Z");
  });
});
