// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { AvatarPicker, checkAvatarFile, type AvatarPickerProps } from "./avatar-picker.jsx";

const base = {
  name: "nancy",
  initials: "N",
  tone: "pink",
  maxBytes: 2048,
  onClear: () => {},
} satisfies Partial<AvatarPickerProps>;

function mount(props: Pick<AvatarPickerProps, "state" | "onPick"> & Partial<AvatarPickerProps>) {
  const host = document.createElement("div");
  const dispose = render(() => <AvatarPicker {...base} {...props} />, host);
  return { host, dispose };
}

function choose(host: HTMLElement, file: File) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("checkAvatarFile", () => {
  it("rejects the wrong type before the size and accepts the defaults", () => {
    expect(checkAvatarFile({ type: "image/gif", size: 10 }, { maxBytes: 100 })).toBe("wrong-type");
    expect(checkAvatarFile({ type: "image/gif", size: 1000 }, { maxBytes: 100 })).toBe("wrong-type");
    expect(checkAvatarFile({ type: "image/webp", size: 101 }, { maxBytes: 100 })).toBe("too-big");
    expect(checkAvatarFile({ type: "image/jpeg", size: 100 }, { maxBytes: 100 })).toBe("ok");
    expect(checkAvatarFile({ type: "image/jpeg", size: 1 }, { maxBytes: 100, accept: ["image/png"] })).toBe("wrong-type");
  });
});

describe("avatar picker", () => {
  it("shows initials when empty and the image with an alert-free status when previewing", () => {
    const empty = mount({ state: "empty", onPick: vi.fn() });
    const preview = mount({ state: "preview", value: "data:image/png;base64,AA==", onPick: vi.fn() });
    const stored = mount({ state: "empty", canClear: true, onPick: vi.fn() });
    try {
      expect(empty.host.querySelector(".hx-avatar-picker__fallback")?.textContent).toBe("N");
      expect(empty.host.querySelector("img")).toBeNull();
      expect(empty.host.querySelector('[role="status"]')?.textContent).toBe("png, webp or jpeg, up to \u20682\u2069 kb");
      expect(preview.host.querySelector("img")?.getAttribute("alt")).toBe("avatar preview: \u2068nancy\u2069");
      // one action at a time: choose a file while empty, clear once there is a picture.
      expect(empty.host.querySelector(".hx-avatar-picker__button")?.textContent).toBe("choose file");
      expect(preview.host.querySelector(".hx-avatar-picker__button")?.textContent).toBe("clear image");
      expect(stored.host.querySelector(".hx-avatar-picker__button")?.textContent).toBe("clear image");
    } finally {
      empty.dispose();
      preview.dispose();
      stored.dispose();
    }
  });

  it("announces too big as an alert and lets the host error override it", () => {
    const tooBig = mount({ state: "too-big", onPick: vi.fn() });
    const custom = mount({ state: "wrong-type", error: "that is a gif", onPick: vi.fn() });
    try {
      expect(tooBig.host.querySelector('[role="alert"]')?.textContent).toBe("that image is too big; the limit is \u20682\u2069 kb");
      expect(custom.host.querySelector('[role="alert"]')?.textContent).toBe("that is a gif");
    } finally {
      tooBig.dispose();
      custom.dispose();
    }
  });

  it("reports the picked file, passing it through resize when given", async () => {
    const file = new File(["x"], "me.png", { type: "image/png" });
    const plainPick = vi.fn();
    const plain = mount({ state: "empty", onPick: plainPick });
    const resized = new Blob(["y"], { type: "image/webp" });
    const resize = vi.fn(async () => resized);
    const resizePick = vi.fn();
    const withResize = mount({ state: "empty", onPick: resizePick, resize, maxPx: 64 });
    try {
      choose(plain.host, file);
      expect(plainPick).toHaveBeenCalledWith(file);
      choose(withResize.host, file);
      await vi.waitFor(() => expect(resizePick).toHaveBeenCalledWith(file, resized));
      expect(resize).toHaveBeenCalledWith(file, 64);
      // solid delegates clicks to the document, so the host has to be attached.
      document.body.append(plain.host);
      const click = vi.spyOn(plain.host.querySelector<HTMLInputElement>('input[type="file"]')!, "click");
      plain.host.querySelector<HTMLButtonElement>(".hx-avatar-picker__preview")!.click();
      expect(click).toHaveBeenCalledTimes(1);
      plain.host.remove();
    } finally {
      plain.dispose();
      withResize.dispose();
    }
  });
});
