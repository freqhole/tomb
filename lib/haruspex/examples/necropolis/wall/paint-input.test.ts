import { strict as assert } from "node:assert";
import { test } from "node:test";
import { paintColor } from "./paint-input.ts";

test("right, control, and command painting use black without changing normal painting", () => {
  const left = { button: 0, ctrlKey: false, metaKey: false };
  assert.equal(paintColor("#123456", left), "#123456");
  assert.equal(paintColor("#123456", { ...left, button: 2 }), "#000000");
  assert.equal(paintColor("#123456", { ...left, ctrlKey: true }), "#000000");
  assert.equal(paintColor("#123456", { ...left, metaKey: true }), "#000000");
  assert.equal(paintColor("#123456", { ...left, button: 1 }), undefined);
});
