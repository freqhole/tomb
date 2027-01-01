import { adminErrorMessage } from "@freqhole/haruspex/admin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userAdminClient } from "./userAdmin";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

afterEach(() => mocks.invoke.mockReset());

describe("user admin transport", () => {
  it("preserves structured failure details through the shared client", async () => {
    const response = {
      success: false,
      message: "request failed",
      errors: [{ error_type: "denied", title: "denied", detail: "specific detail" }],
    };
    mocks.invoke.mockResolvedValue(response);
    const error = await userAdminClient({ kind: "local" })
      .listUsers()
      .catch((cause) => cause);
    expect(error).toMatchObject({ message: "denied: specific detail", response });
    expect(adminErrorMessage(error)).toBe("specific detail");
  });

  it("rejects a remote target with no peer address before invoking the transport", async () => {
    await expect(userAdminClient({ kind: "remote", peerAddr: "" }).listUsers()).rejects.toThrow(
      "missing peer address",
    );
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
