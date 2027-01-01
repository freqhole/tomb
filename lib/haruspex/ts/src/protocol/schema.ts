import { z } from "zod";
import { EXTRA_MAX_BYTES, EXTRA_MAX_DEPTH, measureJson } from "../record/extra.js";
import { FeaturesSchema } from "./features.js";
import { agentToWire, parseAgent, type WireAgent } from "../version/agent.js";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const ProfileExtSchema = z.preprocess(
  value => value === null ? undefined : value,
  z.custom<Record<string, JsonValue>>(value => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    try {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return false;
      const { bytes, depth } = measureJson(value);
      if (bytes > EXTRA_MAX_BYTES || depth > EXTRA_MAX_DEPTH) return false;
      const pending: unknown[] = [value];
      while (pending.length) {
        const current = pending.pop();
        if (typeof current === "number" && Number.isInteger(current) && !Number.isSafeInteger(current)) {
          return false;
        }
        if (current !== null && typeof current === "object") pending.push(...Object.values(current));
      }
      return true;
    } catch {
      return false;
    }
  }, "ext must be a bounded JSON object without unsafe integers").optional(),
);

/**
 * the optional status on a profile-response. it is an additive field: a status this release cannot
 * read is dropped and the rest of the message still counts. the profile rules check its content.
 */
export const ProfileStatusSchema = z.preprocess(
  value => value === null ? undefined : value,
  z.strictObject({
    text: z.string(),
    emoji: z.string().optional(),
    clearAt: z.int().optional(),
    via: z.string().optional(),
  }).optional().catch(undefined),
);

/** the grantable role vocabulary carried on the wire. */
export const WireRoleSchema = z.enum(["viewer", "member", "admin", "root"]);
export type WireRole = z.infer<typeof WireRoleSchema>;
const optionalWireString = z.preprocess(
  value => value === null ? undefined : value,
  z.string().optional(),
);
const optionalWireRole = z.preprocess(
  value => value === null ? undefined : value,
  WireRoleSchema.optional(),
);

/** resolution of a knock request. */
export const WireKnockStatusSchema = z.enum(["pending", "accepted", "denied"]);
export type WireKnockStatus = z.infer<typeof WireKnockStatusSchema>;

/** whether a peer may browse without knocking first, or must knock. */
export const BrowseCapabilitySchema = z.enum(["public", "knock"]);
export type BrowseCapability = z.infer<typeof BrowseCapabilitySchema>;

const TolerantBrowseSchema = z.string().transform((value) =>
  value === "public" ? "public" : "knock",
);

/** the agent in a handshake in its canonical wire form; anything malformed reads as absent. */
export const WireAgentSchema = z.unknown().transform((value): WireAgent | undefined => {
  const agent = parseAgent(value);
  return agent === undefined ? undefined : agentToWire(agent);
});

/** capability bag carried on the hello/hello-ok handshake. */
export const CapabilitiesSchema = z.object({
  browse: TolerantBrowseSchema,
  features: FeaturesSchema.optional(),
  agent: WireAgentSchema.optional(),
  profileRevision: z.string().regex(/^[0-9a-f]{64}$/u).optional().catch(undefined),
});
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

/** the wire shape of a knock's account, browse, or resource scope. */
export const WireKnockScopeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("account"),
    requestedUsername: optionalWireString,
  }),
  z.object({
    kind: z.literal("browse"),
  }),
  z.object({
    kind: z.literal("resource"),
    resourceId: z.string(),
    requestedRole: optionalWireRole,
  }),
]);
export type WireKnockScope = z.infer<typeof WireKnockScopeSchema>;

/** a pending-knock entry gossiped in a gossip-digest message. */
export const GossipDigestPendingKnockSchema = z.object({
  knockId: z.string(),
  nodeId: z.string(),
  username: optionalWireString,
  message: z.string(),
  scope: WireKnockScopeSchema,
  knockedAt: z.string(),
});
export type GossipDigestPendingKnock = z.infer<typeof GossipDigestPendingKnockSchema>;
