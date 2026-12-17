import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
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
