// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IdentityFrozen } from "./identity-frozen.jsx";

let host: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); });
afterEach(() => { dispose(); host.remove(); });

it("starts closed, toggles disputed removals both ways and offers recovery", () => {
  const onRecover = vi.fn();
  const onDetails = vi.fn();
  dispose = render(() => <IdentityFrozen model={{ removals: [
    { who: "nancy (laptop)", target: "nancy (phone)", when: "today" },
    { who: "nancy (phone)", target: "nancy (laptop)", when: "today" },
  ] }} onRecover={onRecover} onDetails={onDetails} />, host);
  expect(host.querySelector("h2")?.textContent).toBe("your identity is frozen");
  expect(host.textContent).toContain("device conflict: every device is suspended");
  expect(host.textContent).toContain("your devices disagree and none of them can resolve it. nothing is shared and nothing can be taken over while it is frozen. you can recover with your recovery code.");
  const [recover, details] = Array.from(host.querySelectorAll("button"));
  expect(details.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("ul")).toBeNull();
  recover.click();
  expect(onRecover).toHaveBeenCalledOnce();
  details.click();
  expect(onDetails).toHaveBeenCalledOnce();
  expect(details.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelectorAll("li")).toHaveLength(2);
  expect(host.querySelector("li")?.textContent?.replace(/[\u2068\u2069]/g, "")).toBe("nancy (laptop) tried to remove nancy (phone) today.");
  expect(host.querySelector("ul")?.parentElement?.id).toBe(details.getAttribute("aria-controls"));
  details.click();
  expect(onDetails).toHaveBeenCalledTimes(2);
  expect(details.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("ul")).toBeNull();
});
