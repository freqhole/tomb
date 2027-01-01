// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingRemote } from "../../flows/index.js";
import { UiI18nProvider } from "../ui/i18n/context.jsx";
import { PendingConnections } from "./pending-connections.jsx";

const translate = (key: string, ..._args: unknown[]) => key;

function pending(stage: PendingRemote["stage"]): PendingRemote {
  return {
    id: stage, peer_addr: "example-peer-address", transport: "wasm", stage,
    server_name: null, server_description: null, server_version: null,
    server_image_data: null, server_image_type: null, knock_username: null,
    knock_message: null, error_message: stage === "failed" ? "offline" : null,
  };
}

let dispose: (() => void) | undefined;
let host: HTMLDivElement;

afterEach(() => {
  dispose?.();
  host?.remove();
});

describe("pending connections presentation", () => {
  it("renders stages and routes actions to the selected connection", async () => {
    const failed = pending("failed");
    const testing = pending("testing");
    const select = vi.fn();
    const retry = vi.fn();
    const remove = vi.fn();
    const [rows, setRows] = createSignal([failed, testing]);
    host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => (
      <UiI18nProvider translate={translate}>
        <PendingConnections
          pending={rows()}
          onSelect={select}
          onRetry={retry}
          onRemove={remove}
          classes={{ error: "problem" }}
          Image={(props) => <span data-peer={props.pending.id}>custom image</span>}
        />
      </UiI18nProvider>
    ), host);

    expect(host.textContent).toContain("peer-pending-failed");
    expect(host.textContent).toContain("offline");
    expect(host.querySelector(".problem")?.textContent).toBe("peer-pending-failed");
    expect(host.querySelector('[data-peer="failed"]')?.textContent).toBe("custom image");
    const buttons = host.querySelectorAll("button");
    expect(buttons[1].querySelector('[data-hxp="loading"]')).toBeNull();
    await vi.waitFor(() => expect(buttons[4].querySelector('[data-hxp="loading"]')).not.toBeNull());
    buttons[0].click();
    buttons[1].click();
    buttons[2].click();
    expect(select).toHaveBeenCalledWith(failed);
    expect(retry).toHaveBeenCalledWith(failed);
    expect(remove).toHaveBeenCalledWith(failed);
    expect(buttons[4].disabled).toBe(true);
    buttons[4].click();
    expect(retry).toHaveBeenCalledTimes(1);

    setRows([]);
    expect(host.querySelector("section")).toBeNull();
  });
});
