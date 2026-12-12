import type { ScanCompleteEvent } from "./schema";

export function scanSummary(data: ScanCompleteEvent["data"]): string | undefined {
  if (data.message) return data.message;
  if (data.source === "repair_library") return undefined;

  const count = (value: number, noun: string) =>
    `${value} ${noun}${value === 1 ? "" : "s"}`;
  const added = [
    [data.songs_added, "song"],
    [data.albums_added, "album"],
    [data.artists_added, "artist"],
  ] as const;
  const additions = added.filter(([value]) => value > 0).map(([value, noun]) => count(value, noun));
  const parts: string[] = [];

  if (additions.length) parts.push(`${additions.join(", ")} added`);
  if (data.restored_songs && data.restored_songs > 0)
    parts.push(`${count(data.restored_songs, "song")} restored`);
  if (data.restored_blobs && data.restored_blobs > 0)
    parts.push(`${count(data.restored_blobs, "file")} restored`);
  if (data.blobs_deleted && data.blobs_deleted > 0)
    parts.push(`${count(data.blobs_deleted, "file")} missing`);
  if (data.purged_scan_dirs && data.purged_scan_dirs > 0)
    parts.push(`${count(data.purged_scan_dirs, "dir")} purged`);

  return parts.length ? `scan complete: ${parts.join(", ")}` : undefined;
}
