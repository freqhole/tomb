import type { CeremonyResult } from "./ceremony.js";
import type { RegistrationRecovery, WhoamiOutcome } from "./transport.js";

export interface AuthFacadeResult extends RegistrationRecovery {
  success: boolean;
  error?: string;
  name?: string;
  userId?: string;
  username?: string;
  role?: string;
}

export interface AuthFacadeWhoami {
  success: boolean;
  userId?: string;
  username?: string;
  role?: string;
}

export interface AuthFacadeDeps {
  webauthnRegister(username: string, inviteCode: string): Promise<CeremonyResult>;
  webauthnLogin(username?: string): Promise<CeremonyResult>;
  redeemInvite(username: string, inviteCode: string): Promise<AuthFacadeResult>;
  whoami(): Promise<WhoamiOutcome>;
  isWebAuthnAvailable?(): boolean;
}

export interface AuthFacade {
  whoami(): Promise<AuthFacadeWhoami>;
  loginWithWebauthn(username?: string): Promise<AuthFacadeResult>;
  registerWithWebauthn(username: string, inviteCode: string): Promise<AuthFacadeResult>;
  authenticate(data: {
    username: string;
    inviteCode?: string;
    mode: "login" | "register";
  }): Promise<AuthFacadeResult>;
}

function isPasskeyUnavailableError(name: string | undefined): boolean {
  return (
    name === "NotAllowedError" ||
    name === "NotSupportedError" ||
    name === "SecurityError" ||
    name === "AbortError"
  );
}

export function createAuthFacade(deps: AuthFacadeDeps): AuthFacade {
  async function fallbackToInviteRedemption(
    username: string,
    inviteCode: string,
  ): Promise<AuthFacadeResult> {
    try {
      const result = await deps.redeemInvite(username, inviteCode);
      return result.success
        ? { success: true }
        : { success: false, error: result.error ?? "failed to redeem invite code" };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "failed to redeem invite code",
      };
    }
  }

  async function registerWithWebauthn(
    username: string,
    inviteCode: string,
  ): Promise<AuthFacadeResult> {
    if (deps.isWebAuthnAvailable && !deps.isWebAuthnAvailable()) {
      return fallbackToInviteRedemption(username, inviteCode);
    }

    const result = await deps.webauthnRegister(username, inviteCode);
    if (!result.success) {
      const noCredential = result.error === "browser did not return a credential";
      if (
        !result.registrationRecovery &&
        (isPasskeyUnavailableError(result.name) || noCredential)
      ) {
        return fallbackToInviteRedemption(username, inviteCode);
      }
      return result;
    }
    return { success: true };
  }

  async function loginWithWebauthn(username?: string): Promise<AuthFacadeResult> {
    const result = await deps.webauthnLogin(username);
    return result.success ? { success: true } : result;
  }

  return {
    async whoami() {
      const outcome = await deps.whoami();
      if (!outcome.authenticated) return { success: false };
      return {
        success: true,
        userId: outcome.userId,
        username: outcome.username,
        role: outcome.role,
      };
    },
    loginWithWebauthn,
    registerWithWebauthn,
    async authenticate(data) {
      if (data.mode === "register") {
        if (!data.inviteCode) {
          return { success: false, error: "invite code required for registration" };
        }
        return registerWithWebauthn(data.username, data.inviteCode);
      }
      return loginWithWebauthn(data.username);
    },
  };
}
