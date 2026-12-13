import { describe, expect, it, vi } from "vitest";
import { createHubSelection } from "./hub-selection.js";

describe("hub directory state", () => {
  it("deduplicates added hubs and keeps multiple independent targets", async () => {
    const store = { get: async () => [], set: vi.fn(async () => {}) };
    const state = createHubSelection({ store, onError: vi.fn() });
    await state.load();
    await state.add("https://example.com/");
    await state.add("https://EXAMPLE.com:443");
    await state.add("http://localhost:4177");
    expect(state.targets()).toHaveLength(2);
    expect(state.selected()).toEqual({ type: "http", url: "http://localhost:4177" });
  });
  it("never overwrites a directory after a failed initial load or reload", async () => {
    const get = vi.fn(async () => []).mockRejectedValueOnce(new Error("storage unavailable"));
    const set = vi.fn(async () => {});
    const onError = vi.fn();
    const state = createHubSelection({ store: { get, set }, onError });
    await state.load();
    await state.add("https://example.com");
    expect(set).not.toHaveBeenCalled();
    await state.load();
    await state.add("https://example.com");
    get.mockRejectedValueOnce(new Error("storage unavailable"));
    await state.load();
    await state.add("https://other.example.com");
    expect(set).toHaveBeenCalledTimes(1);
    expect(state.error()).toContain("load saved hubs");
    expect(onError).toHaveBeenCalled();
  });
  it("reports write failure without changing the selected hub", async () => {
    const state = createHubSelection({
      store: {
        get: async () => [],
        set: async () => {
          throw new Error("storage full");
        },
      },
      onError: vi.fn(),
    });
    await state.load();
    await state.add("https://example.com");
    expect(state.selected()).toBeNull();
    expect(state.error()).toBe("storage full");
  });
});
