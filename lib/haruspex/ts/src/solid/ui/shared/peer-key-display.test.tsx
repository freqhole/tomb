// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { PeerKeyDisplay } from "./peer-key-display.jsx";

it.each([
  { denied: false, message: "copied" },
  { denied: true, message: "could not copy the peer id." },
])("copies the full key and reports the result (denied: $denied)", async ({ denied, message }) => {
  const key = `ed25519-v1:${"1234abcd".repeat(8)}`;
  const writeText = vi.fn(async () => {
    if (denied) throw new DOMException("clipboard permission denied", "NotAllowedError");
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => <PeerKeyDisplay value={key} />, host);
  try {
    host.querySelector("button")?.click();
    expect(writeText).toHaveBeenCalledWith(key);
    await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent).toBe(message));
  } finally {
    dispose();
    host.remove();
    vi.unstubAllGlobals();
    log.mockRestore();
  }
});
