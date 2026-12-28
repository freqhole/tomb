import { z } from "zod";

/** the fields of a signed friend statement, read as a plain json object. */
export const statementFieldsSchema = z.record(z.string(), z.unknown());
/** the held bytes of a friend statement: the statement, its signature, and what rides outside it. */
export const friendPayloadSchema = z.object({
  statement: statementFieldsSchema, signature: z.unknown(), authority: z.unknown().optional(), tickets: z.unknown().optional(),
});
