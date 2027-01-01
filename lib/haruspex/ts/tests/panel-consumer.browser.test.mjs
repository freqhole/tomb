import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

test("the published panel entrypoint renders and responds in a browser", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.Element = dom.window.Element;
  globalThis.HTMLElement = dom.window.HTMLElement;

  const [{ InboxPanel }, { render }] = await Promise.all([
    import("@freqhole/haruspex/solid/panel"),
    import("solid-js/web"),
  ]);
  const calls = [];
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => InboxPanel({
    initialTab: "requests",
    input: {
      requests: [{ id: "one", title: "friend request", kind: "friend-request", safe: true, action: "open", rev: 2 }],
      shares: [{ id: "two", title: "future item", kind: "app:future", safe: false }],
    },
    onAction: (...args) => calls.push(args),
  }), host);

  assert.match(host.textContent, /friend request/);
  [...host.querySelectorAll("button")].find(button => button.textContent === "open").click();
  assert.deepEqual(calls, [["one", "open", 2]]);
  [...host.querySelectorAll("button")].find(button => button.textContent === "shares").click();
  assert.match(host.textContent, /future item/);
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "open"), false);
  dispose();
  dom.window.close();
});
