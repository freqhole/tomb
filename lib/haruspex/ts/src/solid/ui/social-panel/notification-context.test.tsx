// @vitest-environment jsdom
import { createRoot, createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { useNotificationContext } from "./notification-context.js";

describe("notification viewing context", () => {
  it("reports focus, visibility and thread changes without retaining a closed thread", async () => {
    let focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    const setContext = vi.fn();
    const [thread, setThread] = createSignal<string | undefined>("one");
    let dispose = () => {};
    createRoot(stop => {
      dispose = stop;
      useNotificationContext({
        list: vi.fn(), subscribe: vi.fn(), markRead: vi.fn(), policy: vi.fn(), setPolicy: vi.fn(), setContext,
      }, thread);
    });
    try {
      await vi.waitFor(() => expect(setContext).toHaveBeenLastCalledWith({ focused: true, thread: "one" }));
      window.dispatchEvent(new Event("blur"));
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: "one" });
      setThread("two");
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: "two" });
      window.dispatchEvent(new Event("focus"));
      expect(setContext).toHaveBeenLastCalledWith({ focused: true, thread: "two" });
      focused = false;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: "two" });
      setThread(undefined);
      expect(setContext).toHaveBeenLastCalledWith({ focused: false, thread: undefined });
      dispose();
      expect(setContext).toHaveBeenLastCalledWith({ focused: false });
      setContext.mockClear();
      window.dispatchEvent(new Event("focus"));
      expect(setContext).not.toHaveBeenCalled();
    } finally { dispose(); vi.restoreAllMocks(); }
  });
});
