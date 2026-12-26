import type { PeerKey } from "../../../identity/index.js";
import type { Signer } from "../../../identity/signing.js";
import {
  GroupInviteSchema, GroupNoticeSchema, GroupReplySchema,
  type GroupCard, type GroupInvite, type GroupNotice, type GroupReply,
} from "../../../protocol/codegen/schema.js";
import { negotiate, type FeatureMap } from "../../../protocol/features.js";
import type { KindEntry } from "../../../protocol/messages.js";
import { reserveHaruspexKinds } from "../../../protocol/registry.js";
import { canonicalJson } from "../../../record/canonical.js";

type Unsigned<M> = M extends { signature: unknown } ? Omit<M, "signature"> : never;
export type GroupMessage = GroupInvite | GroupReply | GroupNotice;
export type GroupBody = Unsigned<GroupMessage>;

export const GROUP_FEATURES = { groups: 2 } as const;
export const agreedGroups = (remote: FeatureMap | undefined) =>
  negotiate(GROUP_FEATURES, remote).supports("groups");

function v1Card({ avatar: _avatar, created_at: _createdAt, ...card }: GroupCard): GroupCard {
  return card;
}

export function groupBodyFor(body: GroupBody, version: number): GroupBody {
  if (version >= 2) return body;
  if (body.type === "haruspex:group-invite") return { ...body, card: v1Card(body.card) };
  if (body.type === "haruspex:group-notice" && body.notice.kind === "updated") {
    return { ...body, notice: { ...body.notice, card: v1Card(body.notice.card) } };
  }
  return body;
}

function entry<M extends GroupMessage>(schema: { parse(value: unknown): M }, ty: M["type"]): KindEntry<M> {
  return { ty, request: false, max_v: 1, decode: (value) => schema.parse(value), encode: (value) => schema.parse(value) };
}

export const GROUP_KINDS: readonly KindEntry<GroupMessage>[] = reserveHaruspexKinds([
  entry(GroupInviteSchema, "haruspex:group-invite"),
  entry(GroupReplySchema, "haruspex:group-reply"),
  entry(GroupNoticeSchema, "haruspex:group-notice"),
]);

export const isGroupKind = (type: unknown): type is GroupMessage["type"] => GROUP_KINDS.some(({ ty }) => ty === type);
export const isGroupMessage = (message: { type: string } | undefined): message is GroupMessage =>
  isGroupKind(message?.type);

export function groupBytes(device: PeerKey, to: PeerKey, body: GroupBody): Uint8Array {
  // the type and version identify the statement; binding the recipient prevents forwarding it.
  return canonicalJson(["haruspex:groups", device, to, body]);
}

export async function signGroup(signer: Signer, to: PeerKey, body: GroupBody): Promise<GroupMessage> {
  return { ...body, signature: await signer.sign(groupBytes(signer.key, to, body)) };
}
