import { describe, expect, it } from "vitest";
import { scanSummary } from "./scanSummary";

const empty = { songs_added: 0, albums_added: 0, artists_added: 0 };

describe("scanSummary", () => {
  it("omits a notification when nothing changed", () => {
    expect(scanSummary(empty)).toBeUndefined();
    expect(
      scanSummary({
        ...empty,
        restored_blobs: 0,
        restored_songs: 0,
        blobs_deleted: 0,
        purged_scan_dirs: 0,
      })
    ).toBeUndefined();
  });

  it("lists only added items with nonzero counts", () => {
    expect(scanSummary({ ...empty, albums_added: 1 })).toBe("scan complete: 1 album added");
    expect(scanSummary({ ...empty, songs_added: 2, artists_added: 1 })).toBe(
      "scan complete: 2 songs, 1 artist added"
    );
  });

  it("reports rescan changes even when nothing was added", () => {
    expect(scanSummary({ ...empty, restored_blobs: 1 })).toBe("scan complete: 1 file restored");
    expect(
      scanSummary({ ...empty, restored_songs: 2, blobs_deleted: 1, purged_scan_dirs: 3 })
    ).toBe("scan complete: 2 songs restored, 1 file missing, 3 dirs purged");
  });

  it("preserves repair messages but skips empty repair notifications", () => {
    expect(scanSummary({ ...empty, source: "repair_library" })).toBeUndefined();
    expect(
      scanSummary({
        ...empty,
        source: "repair_library",
        message: "repair library complete: 1 song waveform backfilled",
      })
    ).toBe("repair library complete: 1 song waveform backfilled");
  });
});
