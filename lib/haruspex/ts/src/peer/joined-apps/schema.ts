import { peerKeyInput } from "../../identity/foundation/schema.js";
import { JoinedAppSchema } from "../codegen/schema.js";
import { z } from "zod";

export const JOINED_APP_KIND = "peer_joined_app";
export const joinedAppName = JoinedAppSchema.shape.app.min(1).refine(app =>
  [...app].length <= 256 && !/[\uD800-\uDFFF]/u.test(app));

export const joinedAppSchema = JoinedAppSchema.extend({
  authority: peerKeyInput,
  app: joinedAppName,
  title: JoinedAppSchema.shape.title.unwrap().unwrap().optional(),
});

export type JoinedApp = z.output<typeof joinedAppSchema>;

export const AppAccessStatusSchema = z.enum(["granted", "no_access", "unconfirmed"]);
export type AppAccessStatus = z.infer<typeof AppAccessStatusSchema>;
