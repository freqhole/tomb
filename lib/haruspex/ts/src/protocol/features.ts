import { z } from "zod";

export const FEATURE_VERSION_MAX = 4294967295;

export type FeatureMap = Readonly<Record<string, number>>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export const FeaturesSchema = z.unknown().transform((value): Record<string, number> => {
  if (!isPlainObject(value)) return {};

  const entries = Object.entries(value).filter(
    ([name, version]) =>
      name !== "__proto__" &&
      name.length > 0 &&
      typeof version === "number" &&
      Number.isInteger(version) &&
      version >= 1 &&
      version <= FEATURE_VERSION_MAX,
  ) as Array<[string, number]>;
  return Object.fromEntries(entries);
});

export interface Agreed {
  readonly features: FeatureMap;
  supports(name: string): number | undefined;
}

export const NO_FEATURES: Agreed = Object.freeze({
  features: Object.freeze({}),
  supports: (_name: string): number | undefined => undefined,
});

export const RELAY_FEATURE = "relay";
export const INBOX_FEATURE = "inbox";
export const INBOX_VERSION = 1;
/** the seal tickets direct exchange; advertised with its handler, not by this constant alone. */
export const SEAL_TICKETS_FEATURE = "seal-tickets";
export const SEAL_TICKETS_VERSION = 1;
export const IDENTITY_SUCCESSION_FEATURE = "identity-succession";

/** the features this haruspex build advertises in hello and hello-ok `capabilities.features`. */
export const HARUSPEX_FEATURES: FeatureMap = { relay: 1 };

/** does the agreed set include relay? a peer that sent no features, or no relay entry, does not relay. */
export function peerRelays(agreed: Agreed): boolean {
  return agreed.supports(RELAY_FEATURE) !== undefined;
}

export function negotiate(local?: FeatureMap, remote?: FeatureMap): Agreed {
  const localFeatures = local ?? {};
  const remoteFeatures = remote ?? {};
  const entries: Array<[string, number]> = [];

  for (const name of Object.keys(localFeatures)) {
    if (!Object.hasOwn(localFeatures, name) || !Object.hasOwn(remoteFeatures, name)) continue;
    entries.push([name, Math.min(localFeatures[name]!, remoteFeatures[name]!)]);
  }

  const features = Object.freeze(Object.fromEntries(entries));
  return Object.freeze({
    features,
    supports(name: string): number | undefined {
      return Object.hasOwn(features, name) ? features[name] : undefined;
    },
  });
}
