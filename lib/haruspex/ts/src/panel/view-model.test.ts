import { describe, expect, it } from "vitest";
import { createPanelViewModel, unknownKindSummary } from "./view-model.js";

describe("panel view model", () => {
  it("projects one tab and keeps unknown kinds generic", () => {
    const unknown = unknownKindSummary("app:future", "future item");
    const view = createPanelViewModel("shares", { shares: [unknown] });
    expect(view.cards).toEqual([{ id: "app:future", title: "future item", kind: "app:future", safe: false }]);
  });

  it("reports the active tab when empty", () => {
    expect(createPanelViewModel("requests", {}).emptyText).toBe("no requests");
  });
});
