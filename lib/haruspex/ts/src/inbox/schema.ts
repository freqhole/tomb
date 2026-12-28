import { z } from "zod";
import { peerKeyInput } from "../identity/foundation/schema.js";
import { AppRelaySchema } from "./codegen/schema.js";

// AppRelay is serialized by the Rust inbox model.
export const appRelaySchema = AppRelaySchema.extend({
  key: peerKeyInput,
  checkedAt: z.int().nonnegative().optional(),
});

export const storedAppRelaySchema = appRelaySchema.strict();

const appFields = {
  app: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  visibility: z.enum(["public", "invite_only"]).optional(),
  kinds: z.array(z.string()),
  version: z.number().int().positive().safe(),
  relay: storedAppRelaySchema.optional(),
};

export const appSchema = z.object({
  ...appFields,
  icon: z.string().optional(),
  scheme: z.string().optional(),
  webUrlTemplate: z.string().optional(),
}).strict();

export const appWireSchema = z.object({
  ...appFields,
  icon: z.string().nullable(),
  scheme: z.string().nullable(),
  web_url_template: z.string().nullable(),
});
