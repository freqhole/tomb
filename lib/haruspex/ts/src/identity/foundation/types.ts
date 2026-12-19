export type PeerKeyErrorCode =
  | "invalid_encoding"
  | "invalid_scheme"
  | "invalid_length"
  | "unsupported_scheme";

export type KnownKeyScheme = { id: "ed25519-v1"; version: 1 } | { id: "p256-v1"; version: 1 };
export type KeyScheme =
  | KnownKeyScheme
  | { id: string; version: number; wire_name: string };

declare const peerKeyBrand: unique symbol;
export type PeerKey = string & { readonly [peerKeyBrand]: "haruspex-peer-key" };

export interface ParsedPeerKey {
  scheme: KeyScheme;
  public_key: Uint8Array;
}

export type PeerKeyParseResult =
  | { ok: true; peer_key: PeerKey; parsed: ParsedPeerKey }
  | { ok: false; error: "invalid_encoding" | "invalid_scheme" | "invalid_length" };

export interface IrohNodeId {
  transport: "iroh";
  node_id: string;
}

export type LegacyIrohMigrationFact = "legacy_ed25519_v1_verified";

export type KnownSuiteId =
  | { kind: "known"; id: "ed25519-v1"; version: 1 }
  | { kind: "known"; id: "p256-v1"; version: 1 }
  | { kind: "known"; id: "aes-256-gcm-v1"; version: 1 }
  | { kind: "known"; id: "hkdf-sha256-v1"; version: 1 }
  | { kind: "known"; id: "p256-ecdh-hkdf-sha256-v1"; version: 1 }
  | { kind: "known"; id: "sha256-v1"; version: 1 };

export interface UnknownSuiteId {
  kind: "unknown";
  id: string;
  version: number;
}

export type SuiteId = KnownSuiteId | UnknownSuiteId;

export interface SuiteRef {
  id: string;
  version: number;
}

export type EndpointKind =
  | "iroh"
  | "https"
  | "dns"
  | "hub"
  | { unknown: string };

export interface Endpoint {
  kind: EndpointKind;
  address: string;
}
