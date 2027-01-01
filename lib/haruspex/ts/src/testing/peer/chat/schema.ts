import { z } from "zod";

/** the target of a held chat_waiting row; the fixture reads nothing else from it. */
export const waitingTargetSchema = z.object({ target: z.string() });
