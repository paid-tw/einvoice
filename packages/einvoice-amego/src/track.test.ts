import { describe, expect, it } from "vitest";
import { TRACK_ALL_MULTI_POOL_OK, TRACK_ALL_OK } from "./__tests__/fixtures.js";
import { summarizeAutoTrackRemaining } from "./track.js";

describe("summarizeAutoTrackRemaining", () => {
  it("counts only in-use auto tracks matching the default empty TrackApiCode pool by default", () => {
    const summary = summarizeAutoTrackRemaining(TRACK_ALL_MULTI_POOL_OK);
    // AE: 30000000..39999999, now 30055176 -> 39999999 - 30055176 = 9944823
    // AF: 00000000..00000099, now "" -> 100
    // Excludes BV (TrackApiCode "WYI"), AD (status 9), AA (category 2).
    expect(summary.remaining).toBe(9944823 + 100);
    expect(summary.tracks).toEqual([
      {
        code: "AE",
        start: "30000000",
        end: "39999999",
        now: "30055176",
        trackApiCode: "",
        remaining: 9944823,
      },
      {
        code: "AF",
        start: "00000000",
        end: "00000099",
        now: "",
        trackApiCode: "",
        remaining: 100,
      },
    ]);
  });

  it("filters by an explicit trackApiCode when provided", () => {
    expect(summarizeAutoTrackRemaining(TRACK_ALL_OK, { trackApiCode: "FSM" })).toEqual({
      remaining: 9990,
      tracks: [
        {
          code: "AA",
          start: "00000000",
          end: "00009999",
          now: "00000009",
          trackApiCode: "FSM",
          remaining: 9990,
        },
      ],
    });

    expect(summarizeAutoTrackRemaining(TRACK_ALL_MULTI_POOL_OK, { trackApiCode: "WYI" })).toEqual({
      remaining: 590,
      tracks: [
        {
          code: "BV",
          start: "88850000",
          end: "88850599",
          now: "88850009",
          trackApiCode: "WYI",
          remaining: 590,
        },
      ],
    });
  });

  it("returns 0 and an empty track list when data is missing or has no matching leaves", () => {
    expect(summarizeAutoTrackRemaining({})).toEqual({ remaining: 0, tracks: [] });
    expect(summarizeAutoTrackRemaining({ data: [null, "bad"] })).toEqual({
      remaining: 0,
      tracks: [],
    });
    expect(summarizeAutoTrackRemaining(TRACK_ALL_OK)).toEqual({ remaining: 0, tracks: [] });
  });

  it("handles leaves with missing optional fields cleanly", () => {
    expect(
      summarizeAutoTrackRemaining({
        data: [{ category: 1, status: 1, start: 1, end: 50, now: null }],
      }),
    ).toEqual({
      remaining: 50,
      tracks: [
        {
          code: "",
          start: "1",
          end: "50",
          now: "",
          trackApiCode: "",
          remaining: 50,
        },
      ],
    });
  });
});
