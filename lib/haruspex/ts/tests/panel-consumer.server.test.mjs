import assert from "node:assert/strict";
import { test } from "node:test";
import { InboxPanel } from "@freqhole/haruspex/solid/panel";
import { renderToString } from "solid-js/web";

test("the published panel entrypoint renders on the server", () => {
  const html = renderToString(() => InboxPanel({
    initialTab: "requests",
    input: { requests: [{ id: "one", title: "friend request", kind: "friend-request", safe: true, action: "open" }] },
  }));
  assert.match(html, /friend request/);
  assert.match(html, /inbox panel/);
});

test("existing Solid and headless panel entrypoints remain importable", async () => {
  const [solid, panel] = await Promise.all([
    import("@freqhole/haruspex/solid"),
    import("@freqhole/haruspex/panel"),
  ]);
  assert.equal(typeof solid.createProfile, "function");
  assert.equal(typeof panel.createPanelViewModel, "function");
});
