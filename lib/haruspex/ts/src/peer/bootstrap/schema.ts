import { z } from "zod";
import {
  BootstrapErrorSchema,
  BridgeBootstrapCapabilitiesSchema,
  BridgeBootstrapOfferSchema,
  BridgeBootstrapStateSchema,
} from "../codegen/schema.js";

const [identityExists, busy, linkUnavailable, , , , failed, invalidProfile] = BootstrapErrorSchema.options;

// the bridge sends the profile rule as a plain string; these are the codes a bootstrap reports.
const profileError = z.enum([
  "display_name_required", "display_name_too_long", "display_name_forbidden_character",
  "bio_too_long", "bio_too_many_lines", "bio_forbidden_character", "avatar_too_large", "avatar_invalid", "handle_invalid",
  "accent_invalid",
]);

/** the bootstrap errors a remote shell reports; seed and cast errors stay rust-only. */
export const bootstrapErrorSchema = z.discriminatedUnion("reason", [
  identityExists,
  busy,
  linkUnavailable,
  failed,
  invalidProfile.extend({ error: profileError }),
]);

export const bootstrapCapabilitiesSchema = BridgeBootstrapCapabilitiesSchema.extend({ restore: z.literal(false) });

export const bootstrapOfferSchema = BridgeBootstrapOfferSchema.extend({
  text: BridgeBootstrapOfferSchema.shape.text.min(1),
  // rust omits `words` rather than sending null.
  words: BridgeBootstrapOfferSchema.shape.words.unwrap().unwrap().length(4).optional(),
});

const [checking, empty, creating, linking, ready, failedState] = BridgeBootstrapStateSchema.options;
const capabilities = { capabilities: bootstrapCapabilitiesSchema };

/** `bootstrap_state`: the phase with its detail, plus the capabilities. */
export const bootstrapStateSchema = z.discriminatedUnion("phase", [
  checking.extend(capabilities),
  empty.extend(capabilities),
  creating.extend(capabilities),
  ready.extend(capabilities),
  linking.extend({ offer: bootstrapOfferSchema.nullish(), ...capabilities }),
  failedState.extend({ error: bootstrapErrorSchema, ...capabilities }),
]);
