import type { AvatarHello, AvatarMessage } from "../../../avatar/messages.js";
import type { PeerKey } from "../../../identity/index.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import type { SyncRecord } from "../../../sync/merge.js";

export interface AvatarExchange {
  advertisement(device: PeerKey): Promise<Pick<AvatarHello, "avatarBlobId"> | undefined>;
  observe(device: PeerKey, message: AvatarHello): Promise<void>;
  reply(device: PeerKey, request: Extract<AvatarMessage, { type: "haruspex:avatar-request" }>): Promise<AvatarMessage>;
  arrived(device: PeerKey, greet?: boolean): Promise<void>;
  received(device: PeerKey, hash: string): Promise<void>;
  synced(device: PeerKey, receivedHash: unknown): Promise<void>;
  /** as a member: fetches the pictures of the groups this device's identity owns that are not held yet. */
  groupPictures(device: PeerKey): Promise<void>;
  /** greets a friend's devices so they fetch what they miss from us (a new member, a group picture). */
  offer(peer: PeerKey): Promise<void>;
  cleanup(): Promise<void>;
  read(snapshot: SocialSnapshot): Promise<ReadonlyMap<PeerKey, { avatar?: string; avatarPending?: true }>>;
  /** the group pictures by hash, for the groups this peer owns or is a member of. */
  readGroups(): Promise<ReadonlyMap<string, { avatar?: string; avatarPending?: true }>>;
  writeOwn(data: string, fields?: Record<string, unknown>): Promise<void>;
  /** stores a group picture and runs `commit` with its hash in the same turn, so no sweep can drop it between. */
  writeGroup(data: string, commit: (hash: string) => Promise<void>): Promise<void>;
  undo(id: string): Promise<SyncRecord | undefined>;
  close(): void;
}
