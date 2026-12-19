import { afterEach, describe, expect, it, vi } from "vitest";
import { whoamiForRemote } from "./authService";
import {
  clearRemote,
  getAuthInfo,
  getAuthStatus,
  patchAuthInfo,
  refreshAll,
  refreshOne,
  setLoggedOut,
} from "./authStatusStore";
import type { HttpRemote } from "../storage/types";

vi.mock("./authService", () => ({ whoamiForRemote: vi.fn() }));
vi.mock("./remoteManager", () => ({ getRemoteById: vi.fn(), onRemoteStatusChange: vi.fn() }));
vi.mock("../../../utils/logger", () => ({ debug: vi.fn() }));

function remote(remote_id: string): HttpRemote {
  return {
    remote_id,
    transport: "http",
    base_url: "https://example.test",
    name: remote_id,
    is_active: true,
    last_connected_at: null,
    created_at: 0,
    updated_at: 0,
    description: null,
    image_url: null,
    image_blob_id: null,
    version: null,
    last_info_check: null,
  };
}

afterEach(() => {
  for (const id of getAuthStatus()().keys()) clearRemote(id);
  vi.clearAllMocks();
});

describe("shared auth status integration", () => {
  it("marks a batch pending, removes old entries and preserves each remote's result", async () => {
    patchAuthInfo("old", { loggedIn: true });
    let resolveAuth!: (result: { success: boolean; username?: string; role?: string }) => void;
    vi.mocked(whoamiForRemote)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAuth = resolve;
          })
      )
      .mockResolvedValueOnce({ success: false });
    const refresh = refreshAll([remote("a"), remote("b")]);
    expect(getAuthInfo("old")).toBeUndefined();
    expect(getAuthInfo("a")).toBeNull();
    resolveAuth({ success: true, username: "alice", role: "admin" });
    await refresh;
    expect(getAuthInfo("a")).toEqual({ loggedIn: true, username: "alice", role: "admin" });
    expect(getAuthInfo("b")?.loggedIn).toBe(false);
    setLoggedOut("a");
    expect(getAuthInfo("a")).toEqual({ loggedIn: false });
    expect(getAuthInfo("b")?.loggedIn).toBe(false);
  });

  it("deduplicates in-flight checks without clearing another remote", async () => {
    patchAuthInfo("other", { loggedIn: true });
    let resolveAuth!: (result: { success: boolean }) => void;
    vi.mocked(whoamiForRemote).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAuth = resolve;
        })
    );
    const first = refreshOne(remote("a"));
    const second = refreshOne(remote("a"));
    expect(getAuthInfo("a")).toBeNull();
    expect(whoamiForRemote).toHaveBeenCalledOnce();
    resolveAuth({ success: true });
    await Promise.all([first, second]);
    expect(getAuthInfo("a")?.loggedIn).toBe(true);
    clearRemote("a");
    expect(getAuthInfo("a")).toBeUndefined();
    expect(getAuthInfo("other")?.loggedIn).toBe(true);
  });
});
