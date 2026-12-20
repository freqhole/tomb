// shared command and store ports for browser and tauri compositions.
import type { P2PIdentity } from "@freqhole/haruspex/identity";
import type { InboxPanelInput } from "@freqhole/haruspex/panel";
import type { HelloAppInfo } from "./apps.js";

export interface HelloIdentity {
  name: string;
  peerKey: string | null;
  nodeId: string;
  hubUrl: string | null;
}

export interface HelloCapabilities {
  friendLink: boolean;
  addFriend: boolean;
  friends: boolean;
  messages: boolean;
  inbox: boolean;
  files: boolean;
  events: boolean;
  profile: boolean;
  createIdentity: boolean;
  profileNotice?: string;
}

export interface FriendView {
  peer: string;
  name: string | null;
  status: string;
  online: boolean;
}

export type HelloEvent =
  | { kind: "presence"; peer: string; online?: boolean }
  | { kind: "nearby"; peer: string; online?: boolean };

export interface HelloApi {
  readonly app: HelloAppInfo;
  readonly capabilities: HelloCapabilities;
  whoami(): Promise<HelloIdentity | null>;
  createIdentity(): Promise<HelloIdentity>;
  friendLink(): Promise<string>;
  addFriend(link: string): Promise<void>;
  sendMessage(peer: string, text: string): Promise<void>;
  sendFile(peer: string, file: File): Promise<{ hash: string; size: number }>;
  listFriends(): Promise<FriendView[]>;
  listInbox(): Promise<InboxPanelInput>;
  subscribe(listener: (event: HelloEvent) => void): Promise<() => void>;
}

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const CHAT_DISABLED_MESSAGE =
  "chat is disabled: no authorized inbox delivery path is available";

export function toHelloIdentity(
  identity: P2PIdentity,
  peerKey: string | null = null,
): HelloIdentity {
  return {
    name: `user-${identity.node_id.slice(0, 8)}`,
    peerKey,
    nodeId: identity.node_id,
    hubUrl: null,
  };
}

export function assertFileSize(file: File): void {
  if (file.size > MAX_FILE_BYTES) {
    throw new Error("files must be 25 MiB or smaller");
  }
}
