import { describe, expect, it } from "vitest";
import { APP_DESCRIPTION_MAX_CHARS, APP_ICON_MAX_BYTES, validateAppDisplay } from "./app-display.js";
import { InboxRegistry } from "./model.js";

const base64Of = (bytes: number) => btoa("\0".repeat(bytes));
const error = (display: Parameters<typeof validateAppDisplay>[0]) => {
  const result = validateAppDisplay(display);
  return result.ok ? undefined : result.error.kind;
};

describe("validateAppDisplay", () => {
  it("accepts a description at the limit, counted in code points, and trims it", () => {
    const atLimit = "\u{1F3B5}".repeat(APP_DESCRIPTION_MAX_CHARS);
    expect(validateAppDisplay({ description: ` ${atLimit} ` })).toEqual({ ok: true, value: { description: atLimit } });
    expect(error({ description: "a".repeat(APP_DESCRIPTION_MAX_CHARS + 1) })).toBe("description-too-long");
  });

  it("drops a blank description and refuses control characters", () => {
    expect(validateAppDisplay({ description: "   " })).toEqual({ ok: true, value: {} });
    expect(error({ description: "two\nlines" })).toBe("description-control-character");
    expect(error({ description: "bell\u0007" })).toBe("description-control-character");
  });

  it("accepts png, jpeg and webp data urls up to the decoded limit", () => {
    for (const mime of ["image/png", "image/jpeg", "image/webp"]) {
      const icon = `data:${mime};base64,${base64Of(APP_ICON_MAX_BYTES)}`;
      expect(validateAppDisplay({ icon })).toEqual({ ok: true, value: { icon } });
    }
    expect(error({ icon: `data:image/png;base64,${base64Of(APP_ICON_MAX_BYTES + 1)}` })).toBe("icon-too-large");
  });

  it("refuses other image types and anything that is not a base64 data url", () => {
    expect(error({ icon: "data:image/svg+xml;base64,PHN2Zy8+" })).toBe("icon-mime-not-allowed");
    expect(error({ icon: "data:image/gif;base64,R0lGOD==" })).toBe("icon-mime-not-allowed");
    expect(error({ icon: "https://example.com/icon.png" })).toBe("icon-not-data-url");
    expect(error({ icon: "data:image/png;base64," })).toBe("icon-not-data-url");
    expect(error({ icon: "data:image/png;base64,abc" })).toBe("icon-not-data-url");
    expect(error({ icon: "data:image/png,plain" })).toBe("icon-not-data-url");
  });

  it("is what the registry checks", () => {
    const registry = new InboxRegistry();
    expect(registry.registerApp({ app: "a", name: "a", kinds: [], version: 1, icon: "data:image/gif;base64,R0lGOD==" }))
      .toEqual({ ok: false, error: { kind: "invalid-display", error: { kind: "icon-mime-not-allowed" } } });
  });
});
