import type { z } from "zod";
import { parsePeerAddress, extractNodeIdStrict } from "../share/peer-addr.js";
import type { WebauthnTransport } from "../webauthn/transport.js";
import {
  GroupMemberSchema,
  GroupSchema,
  GroupSummarySchema,
  LychgateAccountSchema,
  LychgateTargetSchema,
} from "./schema.js";

export {
  GroupMemberSchema,
  GroupSchema,
  GroupSummarySchema,
  LychgateAccountSchema,
  LychgateTargetSchema,
  LychgateTargetsSchema,
} from "./schema.js";

export type LychgateTarget = z.infer<typeof LychgateTargetSchema>;

export function parseLychgateTarget(input: string): LychgateTarget {
  const parsed = parsePeerAddress(input);
  if (!parsed) throw new Error("enter a lychgate address");
  if (parsed.type === "p2p") {
    const node = extractNodeIdStrict(parsed.peerAddr);
    if (!node) throw new Error("enter a valid iroh node ID");
    return LychgateTargetSchema.parse({ type: "p2p", peerAddr: node.toLowerCase() });
  }
  return LychgateTargetSchema.parse({
    type: "http",
    url: new URL(parsed.url).href.replace(/\/+$/, ""),
  });
}
export function lychgateAddress(target: LychgateTarget): string {
  return target.type === "http" ? target.url : target.peerAddr;
}
export function lychgateKey(target: LychgateTarget): string {
  return `${target.type}:${lychgateAddress(target)}`;
}

export type LychgateAccount = z.infer<typeof LychgateAccountSchema>;
export type GroupSummary = z.infer<typeof GroupSummarySchema>;
export type GroupMember = z.infer<typeof GroupMemberSchema>;
export type MemberAction = "add" | "remove" | "promote" | "demote";

export interface LychgateClient {
  transport: WebauthnTransport;
  groups(): Promise<GroupSummary[]>;
  members(group: string): Promise<GroupMember[]>;
  createGroup(name: string): Promise<z.infer<typeof GroupSchema>>;
  changeMember(group: string, identity: string, action: MemberAction): Promise<void>;
  logout(): Promise<void>;
}
export interface LychgateAdapters {
  http(target: Extract<LychgateTarget, { type: "http" }>): LychgateClient;
  p2p?(target: Extract<LychgateTarget, { type: "p2p" }>): LychgateClient;
}
export function connectLychgate(target: LychgateTarget, adapters: LychgateAdapters): LychgateClient {
  if (target.type === "http") return adapters.http(target);
  if (!adapters.p2p)
    throw new Error("this composition has no iroh lychgate adapter; choose an HTTP lychgate");
  return adapters.p2p(target);
}
export interface LychgateDirectoryStore {
  get(): Promise<LychgateTarget[]>;
  set(targets: LychgateTarget[]): Promise<void>;
}
