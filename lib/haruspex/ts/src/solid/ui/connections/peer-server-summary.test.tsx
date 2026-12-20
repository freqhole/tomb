// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it } from "vitest";
import { HxPeerServerSummary } from "./peer-server-summary.jsx";

describe("HxPeerServerSummary", () => {
  it("merges default slot classes with caller classes", () => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <HxPeerServerSummary
        info={{ name: "nancy", description: "tapes", version: "1.0.0" }}
        classes={{ container: "c-container", name: "c-name", version: "c-version" }}
      />
    ), host);
    expect(host.querySelector(".hx-peer-summary")?.classList.contains("c-container")).toBe(true);
    expect(host.querySelector(".hx-peer-summary__name")?.classList.contains("c-name")).toBe(true);
    expect(host.querySelector(".hx-peer-summary__version")?.classList.contains("c-version")).toBe(true);
    expect(host.querySelector(".hx-peer-summary__description")?.textContent).toBe("tapes");
    dispose();
  });
});
