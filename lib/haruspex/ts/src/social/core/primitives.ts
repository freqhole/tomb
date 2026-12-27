import { z } from "zod";

export const MAX_UNIX_MILLIS = Number.MAX_SAFE_INTEGER;

export const RecordIdSchema = z.string().min(1).brand<"RecordId">();
export type RecordId = z.output<typeof RecordIdSchema>;

/** the originating outbound record's envelope id, unchanged through relays. */
export const RequestIdSchema = z.string().min(1).brand<"RequestId">();
export type RequestId = z.output<typeof RequestIdSchema>;

export const EffectIdSchema = z.string().min(1).brand<"EffectId">();
export type EffectId = z.output<typeof EffectIdSchema>;

export const UnixMillisSchema = z.number()
  .int()
  .min(0)
  .max(MAX_UNIX_MILLIS)
  .brand<"UnixMillis">();
export type UnixMillis = z.output<typeof UnixMillisSchema>;
