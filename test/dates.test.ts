import { describe, it, expect } from "vitest";
import {
  parseWindow,
  parseBound,
  inWindow,
  dateIn,
  localOffset,
  windowOffset,
} from "../src/dates.js";

const NOW = new Date("2026-09-08T10:00:00Z");

describe("parseWindow", () => {
  it("expands bare dates to inclusive whole days in --tz", () => {
    const w = parseWindow("2026-08-01", "2026-08-31", "+08:00", NOW);
    expect(w.since).toBe("2026-08-01T00:00:00+08:00");
    expect(w.until).toBe("2026-08-31T23:59:59+08:00");
  });

  it("defaults --until to now", () => {
    const w = parseWindow("2026-09-01", undefined, "+00:00", NOW);
    expect(w.until).toBe(NOW.toISOString());
  });

  it("passes a full ISO timestamp through untouched", () => {
    const w = parseWindow(
      "2026-08-01T09:30:00+08:00",
      "2026-08-01T17:00:00+08:00",
      "+08:00",
      NOW,
    );
    expect(w.since).toBe("2026-08-01T09:30:00+08:00");
    expect(w.until).toBe("2026-08-01T17:00:00+08:00");
  });

  it("accepts Z as the offset", () => {
    const w = parseWindow("2026-08-01", "2026-08-02", "Z", NOW);
    expect(w.since).toBe("2026-08-01T00:00:00+00:00");
  });

  it("requires --since", () => {
    expect(() => parseWindow(undefined, undefined, undefined, NOW)).toThrow(
      /--since is required/,
    );
  });

  it("rejects an inverted window", () => {
    expect(() =>
      parseWindow("2026-08-31", "2026-08-01", "+08:00", NOW),
    ).toThrow(/is after --until/);
  });

  it("rejects a --since in the future", () => {
    expect(() => parseWindow("2027-01-01", undefined, "+08:00", NOW)).toThrow(
      /in the future/,
    );
  });

  it("rejects garbage dates and offsets", () => {
    expect(() => parseWindow("August", undefined, "+08:00", NOW)).toThrow(
      /--since must be a date/,
    );
    expect(() => parseWindow("2026-08-01", "soon", "+08:00", NOW)).toThrow(
      /--until must be a date/,
    );
    expect(() => parseWindow("2026-08-01", undefined, "SGT", NOW)).toThrow(
      /--tz must be an offset/,
    );
  });

  it("falls back to the machine offset when --tz is omitted", () => {
    const w = parseWindow("2026-08-01", "2026-08-01", undefined, NOW);
    expect(w.since.endsWith(localOffset(NOW))).toBe(true);
  });
});

describe("parseBound", () => {
  it("uses the end of day for the end edge", () => {
    expect(parseBound("--until", "2026-08-01", "-05:00", "end")).toBe(
      "2026-08-01T23:59:59-05:00",
    );
  });
});

describe("inWindow", () => {
  const w = {
    since: "2026-08-01T00:00:00+08:00",
    until: "2026-08-31T23:59:59+08:00",
  };
  it("compares instants, not strings", () => {
    // 2026-07-31T16:00:00Z is 2026-08-01T00:00:00+08:00 exactly
    expect(inWindow("2026-07-31T16:00:00.000Z", w)).toBe(true);
    expect(inWindow("2026-07-31T15:59:59.999Z", w)).toBe(false);
    expect(inWindow("2026-08-31T15:59:59.000Z", w)).toBe(true);
    expect(inWindow("2026-08-31T16:00:00.000Z", w)).toBe(false);
  });
  it("treats missing or malformed timestamps as outside", () => {
    expect(inWindow(null, w)).toBe(false);
    expect(inWindow("", w)).toBe(false);
    expect(inWindow("yesterday", w)).toBe(false);
  });
});

describe("dateIn / windowOffset", () => {
  it("renders the calendar date in the window's offset", () => {
    expect(dateIn("2026-08-31T18:30:00.000Z", "+08:00")).toBe("2026-09-01");
    expect(dateIn("2026-08-31T18:30:00.000Z", "-05:00")).toBe("2026-08-31");
    expect(dateIn(undefined, "+08:00")).toBe("");
  });
  it("reads the offset back off a resolved window", () => {
    expect(
      windowOffset({ since: "2026-08-01T00:00:00+08:00", until: "x" }),
    ).toBe("+08:00");
    expect(windowOffset({ since: "2026-08-01T00:00:00Z", until: "x" })).toBe(
      "+00:00",
    );
  });
});
