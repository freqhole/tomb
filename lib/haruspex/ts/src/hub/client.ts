import { z } from "zod";
import { parsePeerAddress, extractNodeIdStrict } from "../share/peer-addr.js";
import type { WebauthnTransport } from "../webauthn/transport.js";

export const HubTargetSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("http"),
    url: z.url().refine((value) => {
      const url = new URL(value);
      return (
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.protocol === "https:" ||
          (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
      );
    }, "use HTTPS, or HTTP on localhost; do not include credentials, queries or fragments"),
  }),
  z.object({ type: z.literal("p2p"), peerAddr: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
export type HubTarget = z.infer<typeof HubTargetSchema>;
export const HubTargetsSchema = z.array(HubTargetSchema);

export function parseHubTarget(input: string): HubTarget {
  const parsed = parsePeerAddress(input);
  if (!parsed) throw new Error("enter a hub address");
  if (parsed.type === "p2p") {
    const node = extractNodeIdStrict(parsed.peerAddr);
    if (!node) throw new Error("enter a valid iroh node ID");
    return HubTargetSchema.parse({ type: "p2p", peerAddr: node.toLowerCase() });
  }
  return HubTargetSchema.parse({
    type: "http",
    url: new URL(parsed.url).href.replace(/\/+$/, ""),
  });
}
export function hubAddress(target: HubTarget): string {
  return target.type === "http" ? target.url : target.peerAddr;
}
export function hubKey(target: HubTarget): string {
  return `${target.type}:${hubAddress(target)}`;
}

export const HubAccountSchema = z.object({
  authenticated: z.literal(true),
  userId: z.uuid(),
  username: z.string().min(1),
});
export type HubAccount = z.infer<typeof HubAccountSchema>;
export const GroupSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  color: z.string().nullable(),
  created_at: z.number(),
});
export const GroupSummarySchema = GroupSchema.extend({ is_admin: z.boolean() });
export type GroupSummary = z.infer<typeof GroupSummarySchema>;
export const GroupMemberSchema = z.object({
  identity_id: z.uuid(),
  username: z.string().nullable(),
  is_admin: z.boolean(),
});
export type GroupMember = z.infer<typeof GroupMemberSchema>;
export type MemberAction = "add" | "remove" | "promote" | "demote";

export interface HubClient {
  transport: WebauthnTransport;
  groups(): Promise<GroupSummary[]>;
  members(group: string): Promise<GroupMember[]>;
  createGroup(name: string): Promise<z.infer<typeof GroupSchema>>;
  changeMember(group: string, identity: string, action: MemberAction): Promise<void>;
  logout(): Promise<void>;
}
export interface HubAdapters {
  http(target: Extract<HubTarget, { type: "http" }>): HubClient;
  p2p?(target: Extract<HubTarget, { type: "p2p" }>): HubClient;
}
export function connectHub(target: HubTarget, adapters: HubAdapters): HubClient {
  if (target.type === "http") return adapters.http(target);
  if (!adapters.p2p)
    throw new Error("this composition has no iroh hub adapter; choose an HTTP hub");
  return adapters.p2p(target);
}
export interface HubDirectoryStore {
  get(): Promise<HubTarget[]>;
  set(targets: HubTarget[]): Promise<void>;
}
