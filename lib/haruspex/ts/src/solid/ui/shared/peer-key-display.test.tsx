// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { PeerKeyDisplay } from "./peer-key-display.jsx";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const mount = (ui: () => ReturnType<typeof PeerKeyDisplay>) => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(ui, host);
  return { host, dispose, copy: () => host.querySelector<HTMLButtonElement>("button.hx-copy")! };
};

it("copies the full key, reads \"copied!\" in the button for five seconds, then resets", async () => {
  vi.useFakeTimers();
  const key = `ed25519-v1:${"1234abcd".repeat(8)}`;
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { host, dispose, copy } = mount(() => <PeerKeyDisplay value={key} />);
  try {
    // an id has no "peer id" prefix; the row is the id, a copy button and a qr button.
    expect(host.textContent).not.toContain("peer id");
    copy().click();
    expect(writeText).toHaveBeenCalledWith(key);
    await vi.advanceTimersByTimeAsync(0);
    expect(copy().hasAttribute("data-copied")).toBe(true);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("copied!");
    expect(copy().getAttribute("aria-label")).toBe("copy peer id");
    // both labels stay in the button so its width does not change.
    expect(Array.from(copy().querySelectorAll("span"), span => span.textContent)).toEqual(["copy", "copied!"]);
    vi.advanceTimersByTime(4999);
    expect(copy().hasAttribute("data-copied")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(copy().hasAttribute("data-copied")).toBe(false);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("");
  } finally {
    dispose();
  }
});

it("says so when the clipboard refuses", async () => {
  const writeText = vi.fn(async () => { throw new DOMException("clipboard permission denied", "NotAllowedError"); });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { host, dispose, copy } = mount(() => <PeerKeyDisplay value="ed25519-v1:abcd" />);
  try {
    copy().click();
    await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent).toBe("could not copy the peer id."));
    expect(copy().hasAttribute("data-copied")).toBe(false);
  } finally {
    dispose();
    log.mockRestore();
  }
});

it("shows the complete link offer and copies it with link-specific feedback", async () => {
  const offer = `hx-link:${"abcdef".repeat(12)}`;
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { host, dispose, copy } = mount(() => <PeerKeyDisplay value={offer} kind="link-offer" />);
  try {
    expect(host.querySelector("code")?.textContent).toBe(offer);
    expect(copy().getAttribute("aria-label")).toBe("copy link offer");
    copy().click();
    expect(writeText).toHaveBeenCalledWith(offer);
    await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent).toBe("copied!"));
  } finally {
    dispose();
  }
});
