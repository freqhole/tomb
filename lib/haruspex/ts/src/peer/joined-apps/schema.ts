import { peerKeyInput } from "../../identity/foundation/schema.js";
import { JoinedAppSchema } from "../codegen/schema.js";
import type { z } from "zod";

export const joinedAppSchema = JoinedAppSchema.extend({
  authority: peerKeyInput,
  app: JoinedAppSchema.shape.app.min(1).refine(app => [...app].length <= 256),
  title: JoinedAppSchema.shape.title.unwrap().unwrap().optional(),
});

export type JoinedApp = z.output<typeof joinedAppSchema>;
