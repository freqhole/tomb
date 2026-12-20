export interface HelloIdentity {
  name: string;
  peerKey: string;
  nodeId: string;
}

export interface HelloApi {
  whoami(): Promise<HelloIdentity | null>;
  createIdentity(): Promise<HelloIdentity>;
  friendLink(): Promise<string>;
}
