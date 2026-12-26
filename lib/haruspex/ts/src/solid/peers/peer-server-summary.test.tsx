// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { PeerServerSummary, type PeerServerSummaryProps } from "./peer-server-summary.jsx";

it("renders reactive server information with injected image and styles", () => {
  const [info, setInfo] = createSignal({
    name: "music hub",
    description: "shared library",
    version: "1.2",
  });
  const [p2p, setP2p] = createSignal(false);
  const host = document.createElement("div");
  const dispose = render(
    () => (
      <PeerServerSummary
        info={info()}
        p2p={p2p()}
        image={<span data-image>image</span>}
        classes={{ name: "custom-name" }}
      />
    ),
    host,
  );
  expect(host.querySelector(".custom-name")?.textContent).toBe("music hub");
  expect(host.querySelector("[data-image]")).not.toBeNull();
  expect(host.textContent).toContain("shared library");
  expect(host.textContent).toContain("version");
  expect(host.textContent).toContain("1.2");
  expect(host.textContent).not.toContain("P2P");
  setInfo({ name: "other hub", description: "", version: "2.0" });
  setP2p(true);
  expect(host.textContent).toContain("other hub");
  expect(host.textContent).not.toContain("shared library");
  expect(host.textContent).toContain("P2P • version");
  expect(host.textContent).toContain("2.0");
  dispose();
});

it("omits the version label when unknown and keeps the transport marker", () => {
  const [info, setInfo] = createSignal<PeerServerSummaryProps["info"]>({ name: "music hub" });
  const [p2p, setP2p] = createSignal(false);
  const host = document.createElement("div");
  const dispose = render(
    () => <PeerServerSummary info={info()} p2p={p2p()} classes={{ version: "version" }} />,
    host,
  );

  expect(host.querySelector(".version")).toBeNull();
  setInfo({ name: "music hub", version: "1.2" });
  expect(host.querySelector(".version")?.textContent).toContain("1.2");
  setInfo({ name: "music hub", version: "" });
  expect(host.querySelector(".version")).toBeNull();
  setP2p(true);
  expect(host.querySelector(".version")?.textContent).toBe("P2P");
  dispose();
});
