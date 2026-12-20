export interface HelloIdentity {
  name: string;
  peerKey: string | null;
  nodeId: string;
  hubUrl: string | null;
}

export interface HelloApi {
  whoami(): Promise<HelloIdentity>;
}
