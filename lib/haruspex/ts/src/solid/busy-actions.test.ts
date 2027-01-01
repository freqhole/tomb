import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createBusyActions } from "./busy-actions.js";

describe("createBusyActions", () => {
  it("marks the row busy while the task runs and clears it after", async () => {
    await createRoot(async (dispose) => {
      const actions = createBusyActions<"delete" | "restore">();
      let release!: () => void;
      const pending = actions.run(
        "delete",
        "u1",
        "delete",
        () => new Promise<void>((resolve) => (release = resolve)),
      );
      expect(actions.busy("delete")).toBe("u1");
      expect(actions.busy("restore")).toBeNull();
      release();
      await pending;
      expect(actions.busy("delete")).toBeNull();
      dispose();
    });
  });

  it("reports a failure once with its label and resolves undefined", async () => {
    await createRoot(async (dispose) => {
      const onError = vi.fn();
      const onSuccess = vi.fn();
      const actions = createBusyActions<"delete">({ onError });
      const result = await actions.run(
        "delete",
        "u1",
        "delete",
        () => Promise.reject(new Error("no")),
        onSuccess,
      );
      expect(result).toBeUndefined();
      expect(onError).toHaveBeenCalledWith("delete", expect.any(Error));
      expect(onSuccess).not.toHaveBeenCalled();
      expect(actions.busy("delete")).toBeNull();
      dispose();
    });
  });

  it("runs onSuccess with the result before the busy flag clears", async () => {
    await createRoot(async (dispose) => {
      const actions = createBusyActions<"update">();
      let busyDuringSuccess: string | null = "unset";
      const result = await actions.run(
        "update",
        "u1",
        "update",
        async () => 7,
        () => {
          busyDuringSuccess = actions.busy("update");
        },
      );
      expect(result).toBe(7);
      expect(busyDuringSuccess).toBe("u1");
      dispose();
    });
  });
});
