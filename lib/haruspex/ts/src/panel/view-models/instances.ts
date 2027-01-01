import type { AccessRole } from "./groups.js";

export interface InstanceTrustReference {
  id: string;
  name: string;
}

export interface TrustedGroupGrant {
  group: InstanceTrustReference; // needs: peer.instanceTrust
  issuer: InstanceTrustReference; // needs: peer.instanceTrust
  role: AccessRole; // needs: peer.instanceTrust
  resource: string; // needs: peer.instanceTrust
}

export interface InstanceTrustView {
  rules: readonly (TrustedGroupGrant & { id: string })[]; // needs: peer.instanceTrust
}

export interface ConnectedInstancesView {
  instances: readonly { // needs: peer.connectedInstances
    id: string;
    name: string;
    accepts: readonly Pick<TrustedGroupGrant, "group" | "issuer">[];
    lastSeen: { label: string; dateTime: string } | null;
  }[];
}
