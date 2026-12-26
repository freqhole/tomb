// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { PermalinkSection } from "./PermalinkSection";
import { tryOpenApp } from "../../utils/tryOpenApp";
import type { Remote } from "../../app/services/storage/schemas/remote";

vi.mock("../buttons/CopyButton", () => ({
  CopyButton: () => null,
}));

vi.mock("../../utils/tryOpenApp", () => ({
  tryOpenApp: vi.fn(() => vi.fn()),
}));

vi.mock("./buildSharePayload", () => ({
  buildSharePayload: vi.fn((_target, source: Remote) => ({
    v: 1,
    s: { n: source.peer_addr },
    k: "album",
    i: "album-id",
  })),
}));

vi.mock("../../utils/permalink", () => ({
  buildShareUrls: vi.fn((payload: { s: { n: string } }) => ({
    webUrl: `https://example.com/?share=web-${payload.s.n}#`,
    appUrl: `freqhole://o/app-${payload.s.n}`,
  })),
}));

vi.mock("./permalinkCandidates", () => ({
  createPermalinkCandidates: () => {
    const candidates = [
      {
        remote: {
          remote_id: "remote-a",
          name: "remote a",
          transport: "wasm",
          peer_addr: "node-a",
          is_active: true,
          last_connected_at: null,
          created_at: 0,
          updated_at: 0,
          description: null,
          image_url: null,
          image_blob_id: null,
          version: null,
          last_info_check: null,
        } as Remote,
        label: "remote a",
        isSource: true,
      },
      {
        remote: {
          remote_id: "remote-b",
          name: "remote b",
          transport: "wasm",
          peer_addr: "node-b",
          is_active: true,
          last_connected_at: null,
          created_at: 0,
          updated_at: 0,
          description: null,
          image_url: null,
          image_blob_id: null,
          version: null,
          last_info_check: null,
        } as Remote,
        label: "remote b",
        isSource: false,
        resolvedTarget: { id: "album-b" },
      },
    ];
    return { candidates: () => candidates, loading: () => false };
  },
}));

afterEach(() => {
  vi.clearAllMocks();
});

it("opens the exact app url for the selected remote candidate", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const source = {
    remote_id: "remote-a",
    name: "remote a",
    transport: "wasm",
    peer_addr: "node-a",
    is_active: true,
    last_connected_at: null,
    created_at: 0,
    updated_at: 0,
    description: null,
    image_url: null,
    image_blob_id: null,
    version: null,
    last_info_check: null,
  } as Remote;

  const dispose = render(() => (
    <PermalinkSection
      target={{ kind: "album", id: "album-a", displayTitle: "album" }}
      source={source}
    />
  ), host);
  try {
    const select = host.querySelector("select") as HTMLSelectElement;
    select.value = "remote-b";
    select.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();

    const appInput = Array.from(host.querySelectorAll("input")).find((input) =>
      input.value.startsWith("freqhole://o/")
    );
    expect(appInput?.value).toBe("freqhole://o/app-node-b");

    const button = Array.from(host.querySelectorAll("button")).find((item) =>
      item.textContent?.includes("open in app")
    );
    button?.click();
    expect(tryOpenApp).toHaveBeenCalledWith(
      "freqhole://o/app-node-b",
      expect.any(Object),
    );
  } finally {
    dispose();
    host.remove();
  }
});
