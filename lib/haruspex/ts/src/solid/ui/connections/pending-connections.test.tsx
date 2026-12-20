// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { PendingRemote } from "../../../flows/add-peer/types.js";
import { HxPendingConnections } from "./pending-connections.jsx";

const pending: PendingRemote = {
  id: "p-1",
  peer_addr: "ef".repeat(32),
  transport: "wasm",
  stage: "failed",
  server_name: "nancy",
  server_description: null,
  server_version: null,
  server_image_data: null,
  server_image_type: null,
  knock_username: null,
  knock_message: null,
  error_message: "timed out",
};

describe("HxPendingConnections", () => {
  it("merges default slot classes with caller classes and forwards callbacks", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const onRetry = vi.fn();
    const dispose = render(() => (
      <HxPendingConnections
        pending={[pending]}
        onSelect={vi.fn()}
        onRetry={onRetry}
        onRemove={vi.fn()}
        classes={{ section: "c-section", row: "c-row", error: "c-error" }}
      />
    ), host);
    expect(host.querySelector(".hx-pending-connections")?.classList.contains("c-section")).toBe(true);
    expect(host.querySelector(".hx-pending-connections__row")?.classList.contains("c-row")).toBe(true);
    expect(host.querySelectorAll(".hx-pending-connections__error.c-error")).toHaveLength(2);
    expect(host.querySelector(".hx-pending-connections__fallback")).not.toBeNull();
    host.querySelector<HTMLButtonElement>(".hx-pending-connections__action")?.click();
    expect(onRetry).toHaveBeenCalledWith(pending);
    dispose();
    host.remove();
  });

  it("shows the supplied empty message only when there are no rows", () => {
    const host = document.createElement("div");
    const [rows, setRows] = createSignal<PendingRemote[]>([]);
    const dispose = render(() => (
      <HxPendingConnections
        pending={rows()}
        emptyText="nothing pending"
        classes={{ empty: "custom-empty" }}
        onSelect={vi.fn()}
        onRetry={vi.fn()}
        onRemove={vi.fn()}
      />
    ), host);

    const empty = () => host.querySelector(".hx-pending-connections__empty.custom-empty");
    expect(empty()?.textContent).toBe("nothing pending");
    expect(host.querySelector("button")).toBeNull();
    setRows([pending]);
    expect(empty()).toBeNull();
    expect(host.querySelector(".hx-pending-connections__row")).not.toBeNull();
    setRows([]);
    expect(empty()?.textContent).toBe("nothing pending");
    dispose();
  });
});
