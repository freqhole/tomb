// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RulesTooNewNotice } from "./rules-too-new-notice.jsx";

let host: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); });
afterEach(() => { dispose(); host.remove(); });

it("explains unsupported rules without app release versions and calls the update action", () => {
  const onCheckUpdate = vi.fn();
  dispose = render(() => <RulesTooNewNotice onCheckUpdate={onCheckUpdate} />, host);
  expect(host.querySelector('[role="note"]')?.textContent).toBe("this identity uses newer device rules than this app understands. update this app to share with it again. nothing is lost.");
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe("check for updates");
  button.click();
  expect(onCheckUpdate).toHaveBeenCalledOnce();
});
