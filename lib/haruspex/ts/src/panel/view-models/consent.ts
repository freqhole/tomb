export interface ConsentRequestView {
  id: string; // needs: peer.appConsent
  app: string; // needs: peer.appConsent
  reason: string; // needs: peer.appConsent
  read: readonly string[]; // needs: peer.appConsent
  write: readonly string[]; // needs: peer.appConsent
  expires: string; // needs: peer.appConsent
  status: "pending" | "granted" | "read-only" | "declined" | "expired"; // needs: peer.appConsent
}

export type ConnectedAppView = Pick<ConsentRequestView, "id" | "app" | "read" | "write" | "expires"> & {
  /** a small `data:image/...` url; anything longer than `APP_ICON_MAX_CHARS` falls back to the app's letter. */
  icon?: string; // follow-up: app registrations do not carry a bounded icon on the wire yet
  /** one line; cut at `APP_DESCRIPTION_MAX_CHARS`. */
  description?: string; // follow-up: app registrations do not carry a description on the wire yet
};

export const APP_ICON_MAX_CHARS = 64 * 1024;
export const APP_DESCRIPTION_MAX_CHARS = 140;
