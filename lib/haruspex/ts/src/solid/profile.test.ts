import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
  createAddPasskey,
  createProfile,
  type ProfileClient,
  type ProfileResult,
  type WhoAmI,
} from "./profile.js";

const user: WhoAmI = { user_id: "account-1", username: "alice", role: "member" };
const invite = { code: "link-code", expires_at: 123 };

function success<T>(data: T): ProfileResult<T> {
  return { success: true, data };
}

function failure<T>(detail = "request failed"): ProfileResult<T> {
  return { success: false, errors: [{ error_type: "failure", detail }] };
}

function makeClient(overrides: Partial<ProfileClient> = {}): ProfileClient {
  return {
    whoami: vi.fn(async () => success(user)),
    listPasskeys: vi.fn(async () => success([])),
    listOwnInvites: vi.fn(async () => success([])),
    updateUsername: vi.fn(async () => success(user)),
    generateSelfAccountLink: vi.fn(async () => success(invite)),
    revokeOwnInvite: vi.fn(async () => success(undefined)),
    updatePasskeyName: vi.fn(async () => success(undefined)),
    deletePasskey: vi.fn(async () => success(undefined)),
    ...overrides,
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("createProfile", () => {
  it("updates the username and refreshes profile data", async () => {
    await createRoot(async (dispose) => {
      const client = makeClient();
      const hooks = { onSuccess: vi.fn(), onError: vi.fn() };
      const profile = createProfile(client, hooks);
      await flush();
      profile.setUsernameInput("  bob  ");

      await profile.handleUpdateUsername();

      expect(client.updateUsername).toHaveBeenCalledWith({ username: "bob" });
      expect(hooks.onSuccess).toHaveBeenCalledWith("username updated");
      expect(profile.usernameEditing()).toBe(false);
      expect(profile.usernameBusy()).toBe(false);
      dispose();
    });
  });

  describe("createAddPasskey", () => {
    it("reports when invite generation is unavailable", async () => {
      await createRoot(async (dispose) => {
        const flow = createAddPasskey({ register: vi.fn(), onRegistered: vi.fn() });
        await flow.prepare("alice");
        expect(flow.error()).toBe("invite generation is not available");
        expect(flow.busy()).toBe(false);
        dispose();
      });
    });

    it("uses the returned invite directly without relying on the invite list", async () => {
      await createRoot(async (dispose) => {
        const listOwnInvites = vi.fn()
          .mockResolvedValueOnce(success([{ code: "unrelated", expires_at: 123 }]))
          .mockRejectedValue(new Error("list unavailable"));
        const client = makeClient({ listOwnInvites });
        const profile = createProfile(client, { onSuccess: vi.fn(), onError: vi.fn() });
        await flush();
        let resolveInvite!: (result: ProfileResult<typeof invite>) => void;
        const generateInvite = vi.fn(() => new Promise<ProfileResult<typeof invite>>((resolve) => {
          resolveInvite = resolve;
        }));
        const flow = createAddPasskey({
          register: vi.fn(),
          generateInvite,
          onRegistered: vi.fn(),
        });

        const pending = flow.prepare("alice");
        expect(flow.busy()).toBe(true);
        resolveInvite(success(invite));
        await pending;

        expect(flow.busy()).toBe(false);
        expect(flow.mode()).toBe("register");
        expect(flow.username()).toBe("alice");
        expect(flow.inviteCode()).toBe("link-code");
        expect(profile.inviteCodes()[0]?.code).toBe("unrelated");
        expect(listOwnInvites).toHaveBeenCalledTimes(1);
        dispose();
      });
    });

    it("reports invite generation failures and clears errors on retry", async () => {
      await createRoot(async (dispose) => {
        const generateInvite = vi.fn()
          .mockResolvedValueOnce({ success: false })
          .mockRejectedValueOnce(new Error("connection failed"))
          .mockResolvedValueOnce(success(invite));
        const flow = createAddPasskey({ register: vi.fn(), generateInvite, onRegistered: vi.fn() });

        await flow.prepare("alice");
        expect(flow.error()).toBe("failed to generate invite code");
        expect(flow.busy()).toBe(false);
        expect(flow.mode()).toBeNull();
        await flow.prepare("alice");
        expect(flow.error()).toBe("connection failed");
        const pending = flow.prepare("alice");
        expect(flow.error()).toBeNull();
        expect(flow.busy()).toBe(true);
        await pending;
        expect(flow.error()).toBeNull();
        expect(flow.busy()).toBe(false);
        expect(flow.inviteCode()).toBe("link-code");
        dispose();
      });
    });

    it("validates trimmed fields with username checked first", async () => {
      await createRoot(async (dispose) => {
        const register = vi.fn();
        const flow = createAddPasskey({
          register,
          onRegistered: vi.fn(),
        });

        await flow.submit();
        expect(flow.error()).toBe("username is required");

        flow.setUsername("  alice  ");
        await flow.submit();
        expect(flow.error()).toBe("invite code is required");
        expect(register).not.toHaveBeenCalled();
        dispose();
      });
    });

    it("clears errors and sends trimmed registration values", async () => {
      await createRoot(async (dispose) => {
        const register = vi.fn(async () => ({ success: true }));
        const onRegistered = vi.fn();
        const onSuccess = vi.fn();
        const flow = createAddPasskey({ register, onRegistered, onSuccess });
        flow.setUsername("  alice  ");
        flow.setInviteCode("  invite-code  ");

        await flow.submit();

        expect(register).toHaveBeenCalledWith("alice", "invite-code");
        expect(onSuccess).toHaveBeenCalledWith("passkey registered");
        expect(onRegistered).toHaveBeenCalled();
        expect(flow.mode()).toBeNull();
        expect(flow.username()).toBe("");
        expect(flow.inviteCode()).toBe("");
        expect(flow.busy()).toBe(false);
        dispose();
      });
    });

    it("shows unsuccessful registration errors without refreshing", async () => {
      await createRoot(async (dispose) => {
        const onRegistered = vi.fn();
        const flow = createAddPasskey({
          register: vi.fn(async () => ({ success: false, error: "invite expired" })),
          onRegistered,
        });
        flow.setMode("register");
        flow.setUsername("alice");
        flow.setInviteCode("code");

        await flow.submit();

        expect(flow.error()).toBe("invite expired");
        expect(flow.mode()).not.toBeNull();
        expect(onRegistered).not.toHaveBeenCalled();
        expect(flow.busy()).toBe(false);
        dispose();
      });
    });

    it("uses the fallback for unsuccessful and thrown registrations", async () => {
      await createRoot(async (dispose) => {
        const flow = createAddPasskey({
          register: vi.fn(async () => ({ success: false })),
          onRegistered: vi.fn(),
        });
        flow.setUsername("alice");
        flow.setInviteCode("code");
        await flow.submit();
        expect(flow.error()).toBe("passkey registration failed");

        const thrown = createAddPasskey({
          register: vi.fn(async () => {
            throw new Error("web authentication unavailable");
          }),
          onRegistered: vi.fn(),
        });
        thrown.setUsername("alice");
        thrown.setInviteCode("code");
        await thrown.submit();
        expect(thrown.error()).toBe("web authentication unavailable");
        expect(thrown.busy()).toBe(false);
        dispose();
      });
    });

    it("always ends busy and cancel resets the flow", async () => {
      await createRoot(async (dispose) => {
        const flow = createAddPasskey({
          register: vi.fn(async () => {
            throw "failed";
          }),
          onRegistered: vi.fn(),
        });
        flow.setMode("register");
        flow.setUsername("alice");
        flow.setInviteCode("code");
        await flow.submit();
        expect(flow.error()).toBe("passkey registration failed");
        expect(flow.busy()).toBe(false);

        flow.cancel();
        expect(flow.mode()).toBeNull();
        expect(flow.username()).toBe("");
        expect(flow.inviteCode()).toBe("");
        expect(flow.error()).toBeNull();
        dispose();
      });
    });
  });

  it("shows username failures and reports them through onError", async () => {
    await createRoot(async (dispose) => {
      const client = makeClient({
        updateUsername: vi.fn(async () => failure<WhoAmI>("name unavailable")),
      });
      const hooks = { onSuccess: vi.fn(), onError: vi.fn() };
      const profile = createProfile(client, hooks);
      await flush();
      profile.setUsernameInput("bob");

      await profile.handleUpdateUsername();

      expect(profile.usernameError()).toBe("name unavailable");
      expect(profile.usernameBusy()).toBe(false);
      expect(hooks.onError).toHaveBeenCalledWith("name unavailable");
      dispose();
    });
  });

  it("refreshes invite codes after generating and revoking one", async () => {
    await createRoot(async (dispose) => {
      const listOwnInvites = vi
        .fn()
        .mockResolvedValueOnce(success([]))
        .mockResolvedValueOnce(success([invite]))
        .mockResolvedValueOnce(success([]));
      const client = makeClient({ listOwnInvites });
      const profile = createProfile(client, { onSuccess: vi.fn(), onError: vi.fn() });
      await flush();

      await profile.handleGenerateInvite();
      expect(profile.inviteCodes()).toEqual([invite]);

      await profile.handleRevokeInvite(invite.code);
      expect(profile.inviteCodes()).toEqual([]);
      expect(client.revokeOwnInvite).toHaveBeenCalledWith({ code: invite.code });
      expect(listOwnInvites).toHaveBeenCalledTimes(3);
      expect(profile.generatingInvite()).toBe(false);
      expect(profile.revokingCode()).toBeNull();
      dispose();
    });
  });

  it("clears passkey action flags and reports unsuccessful mutations", async () => {
    await createRoot(async (dispose) => {
      const hooks = { onSuccess: vi.fn(), onError: vi.fn() };
      const client = makeClient({
        updatePasskeyName: vi.fn(async () => failure("rename denied")),
        deletePasskey: vi.fn(async () => failure("delete denied")),
      });
      const profile = createProfile(client, hooks);
      await flush();
      profile.setNameInput("laptop");

      await profile.handleSavePasskeyName("credential-1");
      await profile.handleDelete("credential-1");

      expect(profile.nameBusy()).toBe(false);
      expect(profile.deleting()).toBeNull();
      expect(hooks.onError).toHaveBeenCalledWith("rename denied");
      expect(hooks.onError).toHaveBeenCalledWith("delete denied");
      dispose();
    });
  });
});
