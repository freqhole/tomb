export interface ConsentRequestView {
  id: string; // needs: peer.appConsent
  app: string; // needs: peer.appConsent
  reason: string; // needs: peer.appConsent
  read: readonly string[]; // needs: peer.appConsent
  write: readonly string[]; // needs: peer.appConsent
  expires: string; // needs: peer.appConsent
  status: "pending" | "granted" | "read-only" | "declined" | "expired"; // needs: peer.appConsent
}

export type ConnectedAppView = Pick<ConsentRequestView, "id" | "app" | "read" | "write" | "expires">;
