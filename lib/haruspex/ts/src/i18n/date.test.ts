import { describe, expect, it } from "vitest";
import { formatDate } from "./date.js";

const options = { locale: "en-US", timeZone: "UTC", now: Date.parse("2026-12-22T12:00:00Z") };
const at = (hours: number) => options.now + hours * 3_600_000;
const clean = (value: string) => value.replace(/[\u2068\u2069]/g, "");

describe("formatDate", () => {
  it("formats recent past and future with explicit boundaries", () => {
    expect(formatDate(options.now - 59_999, options)).toBe("just now");
    expect(formatDate(options.now - 60_000, options)).toBe("1 minute ago");
    expect(formatDate(at(-5), options)).toBe("5 hours ago");
    expect(clean(formatDate(at(-6), options))).toBe("today at 6:00 am");
    expect(formatDate(at(-13), options)).toBe("yesterday");
    expect(formatDate(at(72), options)).toBe("in 3 days");
    expect(formatDate(at(24 * 20), options)).toBe("in 20 days");
    expect(formatDate(null, options)).toBe("never");
  });

  it("uses calendar dates, a week boundary and years", () => {
    expect(formatDate(at(-6 * 24), options)).toBe("6 days ago");
    expect(formatDate(at(-7 * 24), options)).toBe("dec 15");
    expect(formatDate("2025-12-22T12:00:00Z", options)).toBe("dec 22, 2025");
    expect(formatDate("2026-12-22", options, "day")).toBe("today");
    expect(formatDate("2026-12-21", options, "day")).toBe("yesterday");
    expect(formatDate("2026-02-13", options, "day")).toBe("february 13");
    expect(formatDate("bad", options)).toBe("");
    expect(formatDate("2026-02-31", options)).toBe("");
  });

  it("uses the supplied locale and time zone", () => {
    const french = { ...options, locale: "fr-FR", timeZone: "America/Los_Angeles" };
    expect(formatDate(at(-2), french)).toBe("il y a 2 heures");
    expect(formatDate("2026-12-21", french, "day")).toBe("hier");
    expect(formatDate("2026-12-22", french)).toBe("aujourd’hui");
    expect(formatDate("2026-02-13", french, "day")).toBe("13 février");
    expect(formatDate("2026-12-22T03:00:00Z", french)).toBe("hier");
  });
});
