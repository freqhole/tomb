// ordered entries: an append-mostly log per (kind, stream), read a page at a time by a time
// cursor. a chat thread's messages are one stream. entries order by `at`, then by `id`, and an
// entry id is unique within its stream, so a write of the same id twice keeps the first.

import { z } from "zod";
import type { JsonValue } from "../policy/types.js";
import { SocialStoreError } from "./store-error.js";

export interface OrderedCursor {
  readonly at: number;
  readonly id: string;
}

export interface OrderedEntry {
  readonly id: string;
  readonly at: number;
  readonly value: JsonValue;
}

/**
 * `before` reads the entries older than the cursor (or the newest, without one); `after` reads
 * the entries newer than it, the closest first. either way a page comes back newest first.
 */
export type OrderedPage =
  | { readonly before?: OrderedCursor; readonly after?: undefined; readonly limit: number }
  | { readonly after: OrderedCursor; readonly before?: undefined; readonly limit: number };

export const ORDERED_PAGE_MAX = 500;

const name = z.string().min(1).max(128);

export const OrderedCursorSchema: z.ZodType<OrderedCursor> = z.strictObject({
  at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  id: name,
});

const entrySchema = z.strictObject({
  id: name,
  at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  value: z.json(),
});

export function parseOrderedName(value: string): string {
  const parsed = name.safeParse(value);
  if (!parsed.success) throw new SocialStoreError("corrupt_record", `invalid ordered stream name: ${value}`);
  return parsed.data;
}

export function parseOrderedEntry(value: unknown): OrderedEntry {
  const parsed = entrySchema.safeParse(value);
  if (!parsed.success) throw new SocialStoreError("corrupt_record", "invalid ordered entry");
  return parsed.data as OrderedEntry;
}

export function parseOrderedPage(page: OrderedPage): OrderedPage {
  if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > ORDERED_PAGE_MAX) {
    throw new SocialStoreError("unavailable", `ordered page limit must be 1..${ORDERED_PAGE_MAX}`);
  }
  if (page.before !== undefined && page.after !== undefined) {
    throw new SocialStoreError("unavailable", "an ordered page takes before or after, not both");
  }
  if (page.after !== undefined) return { after: OrderedCursorSchema.parse(page.after), limit: page.limit };
  return page.before === undefined
    ? { limit: page.limit }
    : { before: OrderedCursorSchema.parse(page.before), limit: page.limit };
}

/** -1, 0 or 1 by (at, id). */
export function compareOrdered(left: OrderedCursor, right: OrderedCursor): number {
  if (left.at !== right.at) return left.at < right.at ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** one page from entries in any order; the reference the store adapters agree with. */
export function selectOrderedPage(entries: Iterable<OrderedEntry>, page: OrderedPage): OrderedEntry[] {
  const all = [...entries].sort(compareOrdered);
  if (page.after !== undefined) {
    const after = page.after;
    return all.filter((entry) => compareOrdered(entry, after) > 0).slice(0, page.limit).reverse();
  }
  const before = page.before;
  const older = before === undefined ? all : all.filter((entry) => compareOrdered(entry, before) < 0);
  return older.slice(Math.max(0, older.length - page.limit)).reverse();
}
