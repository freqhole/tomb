// auth service - abstracts webauthn authentication flows
// handles login and registration with the freqhole server
//
// the passkey ceremony and auth-fallback policy live in haruspex; this file
// binds them to spume's api client and remote transports.

import {
  createAuthFacade,
  registerWithPasskey,
  loginWithPasskey,
  whoami as webauthnWhoami,
  type RegistrationRecovery,
  isWebAuthnAvailable,
} from "@freqhole/haruspex/webauthn";
import { getClientForRemote, httpRemote, isCharnelAvailable } from "../../api/client";
import { createWebauthnTransport } from "./webauthnTransport";
import { debug } from "../../../utils/logger";

// ============================================================================
// p2p webauthn flows
// ============================================================================

export interface P2PAuthResult extends RegistrationRecovery {
  success: boolean;
  userId?: string;
  username?: string;
  error?: string;
}

function p2pRemoteFor(peerAddr: string) {
  const transport = isCharnelAvailable() ? ("app" as const) : ("wasm" as const);
  return { transport, peer_addr: peerAddr };
}

/**
 * register a new passkey over p2p transport.
 *
 * peerAddr - the freqhole server's iroh node address (node_id string).
 * username - the username to register.
 * inviteCode - an AccountLink invite code (required for first passkey on a new identity).
 */
export async function registerWithWebauthnP2P(
  peerAddr: string,
  username: string,
  inviteCode: string,
): Promise<P2PAuthResult> {
  debug("webauthn-p2p", "starting p2p registration for:", username);
  const result = await registerWithPasskey(createWebauthnTransport(p2pRemoteFor(peerAddr)), {
    username,
    inviteCode,
  });
  if (!result.success) {
    debug("webauthn-p2p", "p2p registration error:", result.error);
    return result;
  }
  debug("webauthn-p2p", "p2p registration complete:", result);
  return { success: true, userId: result.userId, username: result.username };
}

/**
 * authenticate with a passkey over p2p transport.
 *
 * username is optional - if omitted the server issues a discoverable-credential
 * challenge and the platform authenticator picks the right passkey.
 * on success the server links the node_id to the user account so subsequent
 * p2p requests from this iroh node are auto-authenticated.
 */
export async function loginWithWebauthnP2P(
  peerAddr: string,
  username?: string,
): Promise<P2PAuthResult> {
  debug("webauthn-p2p", "starting p2p login, username:", username ?? "(discoverable)");
  const result = await loginWithPasskey(createWebauthnTransport(p2pRemoteFor(peerAddr)), { username });
  if (!result.success) {
    debug("webauthn-p2p", "p2p login failed:", result.error);
    return result;
  }
  debug("webauthn-p2p", "p2p login complete:", result);
  return { success: true, userId: result.userId, username: result.username };
}

/**
 * register a first passkey using node-based authentication (no invite code needed).
 *
 * works for users already authenticated to a P2P remote - their node_id is in
 * the allowed peers list, so they can register new passkeys without an invite code.
 *
 * peerAddr - the freqhole server's iroh node address.
 * username - optional; if omitted, uses discoverable credentials.
 */
export async function addPasskeyWithNodeAuth(
  peerAddr: string,
  username?: string,
): Promise<P2PAuthResult> {
  debug(
    "webauthn-p2p-nodeauth",
    "starting first passkey registration, username:",
    username ?? "(discoverable)",
  );
  const result = await registerWithPasskey(createWebauthnTransport(p2pRemoteFor(peerAddr)), {
    username: username || "",
  });
  if (!result.success) {
    debug("webauthn-p2p-nodeauth", "registration failed:", result.error);
    return result;
  }
  debug("webauthn-p2p-nodeauth", "first passkey registered:", result);
  return { success: true, userId: result.userId, username: result.username };
}

export interface AuthResult extends RegistrationRecovery {
  success: boolean;
  error?: string;
}

export interface WhoamiResult {
  success: boolean;
  userId?: string;
  username?: string;
  role?: string;
}

function authFacadeFor(remote: Parameters<typeof createWebauthnTransport>[0]) {
  const transport = createWebauthnTransport(remote);
  return createAuthFacade({
    webauthnRegister: (username, inviteCode) =>
      registerWithPasskey(transport, { username, inviteCode }),
    webauthnLogin: (username) => loginWithPasskey(transport, { username }),
    redeemInvite: async (username, inviteCode) => {
      try {
        const client = await getClientForRemote(remote);
        const result = await client.auth.redeemInvite({
          invite_code: inviteCode,
          username,
          node_id: null,
        });
        if (result.success) return { success: true };
        console.error("invite redemption fallback failed:", result);
        return { success: false, error: "failed to redeem invite code" };
      } catch (error) {
        console.error("invite redemption fallback error:", error);
        throw error;
      }
    },
    whoami: () => webauthnWhoami(transport),
    isWebAuthnAvailable,
  });
}

// check if user is authenticated on a remote
export async function whoami(baseUrl: string): Promise<WhoamiResult> {
  try {
    return await authFacadeFor(httpRemote(baseUrl)).whoami();
  } catch {
    return { success: false };
  }
}

/**
 * whoami against any remote (HTTP or P2P) using the existing client factory.
 * required for gating admin-only UI on P2P remotes where role isn't carried
 * implicitly by the iroh node id.
 *
 * NOTE: this does NOT swallow transport errors - callers (e.g. the auth
 * status store) need to distinguish "not authenticated" (success:false)
 * from "p2p transport not warm yet" (throws) so they can retry.
 */
export async function whoamiForRemote(
  remote: import("../storage/schemas/remote").Remote,
): Promise<WhoamiResult> {
  return authFacadeFor(remote).whoami();
}

// get server info (public endpoint)
export async function getServerInfo(baseUrl: string) {
  const client = await getClientForRemote(httpRemote(baseUrl));
  return client.app.serverInfo();
}

// login with webauthn
export async function loginWithWebauthn(
  baseUrl: string,
  username?: string,
): Promise<AuthResult> {
  return authFacadeFor(httpRemote(baseUrl)).loginWithWebauthn(username);
}

// check if webauthn is supported and available in current context
export { isWebAuthnAvailable } from "@freqhole/haruspex/webauthn";

// register with webauthn through the shared auth facade
export async function registerWithWebauthn(
  baseUrl: string,
  username: string,
  inviteCode: string,
): Promise<AuthResult> {
  return authFacadeFor(httpRemote(baseUrl)).registerWithWebauthn(username, inviteCode);
}

// perform auth (login or register) - unified helper
export async function authenticate(
  baseUrl: string,
  data: {
    username: string;
    inviteCode?: string;
    mode: "login" | "register";
  },
): Promise<AuthResult> {
  return authFacadeFor(httpRemote(baseUrl)).authenticate(data);
}

// logout from a remote server
export async function logout(baseUrl: string): Promise<AuthResult> {
  try {
    const client = await getClientForRemote(httpRemote(baseUrl));
    debug("auth", "logging out from:", baseUrl);
    const result = await client.auth.logout();
    if (result.success) {
      debug("auth", "logout successful");
      return { success: true };
    }
    return { success: false, error: "logout failed" };
  } catch (err) {
    console.error("logout failed:", err);
    return {
      success: false,
      error: err instanceof Error ? err.message : "logout failed",
    };
  }
}
