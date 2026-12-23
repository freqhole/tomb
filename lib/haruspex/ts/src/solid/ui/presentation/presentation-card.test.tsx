// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it } from "vitest";
import { PROFILE_AVATAR_MAX_BYTES, PROFILE_BIO_MAX_CHARS, PROFILE_BIO_MAX_LINES, PROFILE_DISPLAY_NAME_MAX_CHARS } from "../../../social/profile/profile.js";
import { HxPresentationCard } from "./index.js";

it("uses the shared bounds for Unicode text and line breaks", () => {
  const host = document.createElement("div");
  const [bio, setBio] = createSignal("𐐷".repeat(PROFILE_BIO_MAX_CHARS + 1));
  const dispose = render(() => <HxPresentationCard card={{ name: "𐐷".repeat(PROFILE_DISPLAY_NAME_MAX_CHARS + 1), bio: bio() }} />, host);
  try {
    expect(host.querySelector("strong")?.textContent).toBe(`${"𐐷".repeat(PROFILE_DISPLAY_NAME_MAX_CHARS - 1)}…`);
    const renderedBio = () => host.querySelector(".hx-person__bio")?.textContent;
    expect(renderedBio()).toBe(`${"𐐷".repeat(PROFILE_BIO_MAX_CHARS - 1)}…`);
    setBio(`${"line\n".repeat(PROFILE_BIO_MAX_LINES)}unshown`);
    expect(renderedBio()?.split("\n")).toEqual([...Array(PROFILE_BIO_MAX_LINES - 1).fill("line"), "line…"]);
  } finally {
    dispose();
  }
});

it("renders only bounded inline pictures and falls back when absent or undecodable", () => {
  const host = document.createElement("div");
  const data = "data:image/png;base64,AAAA";
  const [picture, setPicture] = createSignal<string | null>();
  const dispose = render(() => <HxPresentationCard card={{ name: "nancy", avatar: data, picture: picture() }} />, host);
  try {
    expect(host.querySelector("img")?.getAttribute("src")).toBe(data);
    setPicture(null);
    expect(host.querySelector("img")).toBeNull();
    setPicture(data);
    host.querySelector("img")?.dispatchEvent(new Event("error"));
    for (const value of [data, undefined, "https://example.test/avatar.png", `blake3:${"0".repeat(64)}`, "data:image/png;base64,!", `data:image/png;base64,${"A".repeat(PROFILE_AVATAR_MAX_BYTES)}`]) {
      setPicture(value);
      expect(host.querySelector("img")).toBeNull();
      expect(host.querySelector(".hx-avatar")?.textContent).toBe("N");
    }
  } finally {
    dispose();
  }
});
