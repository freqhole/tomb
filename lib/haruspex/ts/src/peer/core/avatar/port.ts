import type { AvatarHello, AvatarMessage } from "../../../avatar/messages.js";
import type { PeerKey } from "../../../identity/index.js";
import type { SocialSnapshot } from "../../../social/core/contracts.js";
import type { SyncRecord } from "../../../sync/merge.js";

export interface AvatarExchange {
  advertisement(device: PeerKey): Promise<Pick<AvatarHello, "avatarBlobId"> | undefined>;
  observe(device: PeerKey, message: AvatarHello): Promise<void>;
  reply(device: PeerKey, request: Extract<AvatarMessage, { type: "haruspex:avatar-request" }>): Promise<AvatarMessage>;
  arrived(device: PeerKey): Promise<void>;
  synced(device: PeerKey, receivedHash: unknown): Promise<void>;
  cleanup(): Promise<void>;
  read(snapshot: SocialSnapshot): Promise<ReadonlyMap<PeerKey, { avatar?: string; avatarPending?: true }>>;
  writeOwn(data: string): Promise<void>;
  undo(id: string): Promise<SyncRecord | undefined>;
  close(): void;
}
