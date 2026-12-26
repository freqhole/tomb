import { APP_DESCRIPTION_MAX_CHARS, type AppDisplay } from "../../inbox/app-display.js";

export interface ConsentRequestView {
  id: string; // needs: peer.appConsent
  app: string; // needs: peer.appConsent
  reason: string; // needs: peer.appConsent
  read: readonly string[]; // needs: peer.appConsent
  write: readonly string[]; // needs: peer.appConsent
  expires: string; // needs: peer.appConsent
  status: "pending" | "granted" | "read-only" | "declined" | "expired"; // needs: peer.appConsent
}

/**
 * `icon` is a registered app's `data:image/...` url (checked by `validateAppDisplay`); one longer than
 * `APP_ICON_MAX_CHARS` falls back to the app's letter. `description` is one line of at most `APP_DESCRIPTION_MAX_CHARS`.
 */
export type ConnectedAppView = Pick<ConsentRequestView, "id" | "app" | "read" | "write" | "expires"> & AppDisplay;

export { APP_DESCRIPTION_MAX_CHARS };
/** a display cap on the icon url; below the longest valid icon (see `APP_ICON_MAX_BYTES`), so the UI lane decides when to raise it. */
export const APP_ICON_MAX_CHARS = 64 * 1024;
