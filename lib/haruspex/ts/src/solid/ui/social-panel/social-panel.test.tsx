// @vitest-environment jsdom

import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { createLoopbackChannel } from "../../../testing/peer/bridge-channel.js";
import { createRemotePeer } from "../../../peer/remote.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { SocialPanel } from "./social-panel.jsx";

const snapshot = {
  key: `ed25519-v1:${"1234abcd".repeat(8)}`,
  name: "nancy",
  edges: [],
  pendingRequests: [],
  outboundRequests: [],
  online: [],
  audience: "friends",
  reachability: "friends",
  findings: [],
};

it("keeps profile editing unavailable for a remote peer without profile support", async () => {
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: snapshot })));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ...args) =>
      key === "panel-not-available" ? `${key} ${JSON.stringify(args)}` : key
    }>
      <SocialPanel peer={peer} />
    </UiI18nProvider>
  ), host);

  try {
    const profile = await vi.waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('[aria-label="panel-toolbar-profile"]');
      expect(button).not.toBeNull();
      return button!;
    });
    profile.click();
    await vi.waitFor(() => expect(host.textContent).toContain("peer.setProfile"));
    const unavailable = Array.from(host.querySelectorAll("button"))
      .find(button => button.textContent?.includes("peer.setProfile"));
    expect(unavailable?.disabled).toBe(true);
  } finally {
    dispose();
    host.remove();
  }
});
