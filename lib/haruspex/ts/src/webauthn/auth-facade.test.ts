import { describe, expect, it, vi } from "vitest";
import { createAuthFacade, type AuthFacadeDeps } from "./auth-facade.js";

function makeDeps(overrides: Partial<AuthFacadeDeps> = {}): AuthFacadeDeps {
  return {
    webauthnRegister: vi.fn(async () => ({ success: true as const })),
    webauthnLogin: vi.fn(async () => ({ success: true as const })),
    redeemInvite: vi.fn(async () => ({ success: true })),
    whoami: vi.fn(async () => ({ authenticated: false })),
    isWebAuthnAvailable: vi.fn(() => true),
    ...overrides,
  };
}

describe("createAuthFacade", () => {
  it.each(["NotAllowedError", "NotSupportedError", "SecurityError", "AbortError"])(
    "falls back to invite redemption for %s",
    async (name) => {
      const deps = makeDeps({
        webauthnRegister: vi.fn(async () => ({
          success: false,
          error: "passkey unavailable",
          name,
        })),
      });

      const result = await createAuthFacade(deps).registerWithWebauthn("alice", "invite");

      expect(result).toEqual({ success: true });
      expect(deps.redeemInvite).toHaveBeenCalledWith("alice", "invite");
    },
  );

  it.each([undefined, "UnknownError"])(
    "does not fall back for an unspecified or unrelated failure name (%s)",
    async (name) => {
      const failure = { success: false as const, error: "registration failed", name };
      const deps = makeDeps({ webauthnRegister: vi.fn(async () => failure) });

      const result = await createAuthFacade(deps).registerWithWebauthn("alice", "invite");

      expect(result).toEqual(failure);
      expect(deps.redeemInvite).not.toHaveBeenCalled();
    },
  );

  it("preserves registration recovery instead of falling back", async () => {
    const retryRegistration = vi.fn(async () => ({ success: true }));
    const failure = {
      success: false as const,
      error: "registration needs retry",
      name: "NotAllowedError",
      registrationRecovery: true,
      retryRegistration,
    };
    const deps = makeDeps({ webauthnRegister: vi.fn(async () => failure) });

    const result = await createAuthFacade(deps).registerWithWebauthn("alice", "invite");

    expect(result).toEqual(failure);
    expect(deps.redeemInvite).not.toHaveBeenCalled();
  });
});
