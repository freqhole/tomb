// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { StorageUsageBar } from "./storage-usage.jsx";

it("updates when a storage limit becomes available or is removed", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const [allowed, setAllowed] = createSignal<number>();
  const dispose = render(() => <StorageUsageBar used={1024} allowed={allowed()} />, host);
  try {
    expect(host.querySelector("progress")).toBeNull();
    expect(host.textContent).toContain("no class storage limit");
    setAllowed(4096);
    expect(host.querySelector("progress")?.getAttribute("max")).toBe("4096");
    expect(host.querySelector("progress")?.getAttribute("value")).toBe("1024");
    expect(host.textContent).toContain("KiB");
    setAllowed(undefined);
    expect(host.querySelector("progress")).toBeNull();
    expect(host.textContent).toContain("no class storage limit");
  } finally { dispose(); host.remove(); }
});
