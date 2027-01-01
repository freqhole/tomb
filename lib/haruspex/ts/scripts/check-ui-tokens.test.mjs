import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTokens, violations } from "./check-ui-tokens.mjs";

test("identifies seeded CSS and Solid token violations", () => {
  const css = ".row { gap: 3px; border-radius: var(--hx-radius-sm, 0.5rem); color: rebeccapurple; }\n@media (width < 300px) {}";
  assert.deepEqual(violations("row.css", css).map(hit => hit.token), ["3px", "0.5rem", "rebeccapurple", "300px"]);
  const jsx = '<div style={{ color: "#abcdef", borderRadius: "40%", padding: "var(--hx-inset-sm)", borderColor: "red" }} />';
  assert.deepEqual(violations("row.tsx", jsx).map(hit => hit.token), ["#abcdef", "40%", "red"]);
  const nested = ".row { color: rgb(var(--channel) 0 0); border-radius: 2PX }";
  assert.deepEqual(violations("row.css", nested).map(hit => hit.kind), ["color", "px"]);
});

test("a new occurrence fails and a stale exception fails", () => {
  const original = ".row { gap: 3px; }";
  const allow = "row.css\tpx:3px";
  assert.deepEqual(checkTokens([["row.css", original]], allow), []);
  assert.match(checkTokens([["row.css", `${original}\n.new { gap: 3px }`]], allow)[0], /2: raw px/);
  assert.match(checkTokens([["row.css", ".row { gap: var(--hx-gap-xs) }"]], allow)[0], /stale/);
});
