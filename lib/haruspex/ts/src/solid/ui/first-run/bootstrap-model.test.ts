import { expect, it, vi } from "vitest";
import { createBootstrap, type BootstrapError } from "../../../peer/bootstrap/bootstrap.js";
import { createBootstrapTestPorts } from "../../../testing/bootstrap/ports.js";
import { firstRunModelFromBootstrap } from "./bootstrap-model.js";

it("keeps the empty-state wizard draft outside bootstrap", () => {
  const message = vi.fn();
  const empty = { phase: "empty" } as const;
  expect(firstRunModelFromBootstrap(empty, message)).toEqual({ step: "choice" });
  expect(firstRunModelFromBootstrap(empty, message, { step: "welcome" })).toEqual({ step: "welcome" });
  expect(firstRunModelFromBootstrap(empty, message, { step: "name", name: "nancy" }))
    .toEqual({ step: "name", name: "nancy" });
  expect(firstRunModelFromBootstrap(empty, message, { step: "presence", audience: "nobody" }))
    .toEqual({ step: "presence", audience: "nobody" });
  expect(message).not.toHaveBeenCalled();
});

it("maps busy phases and localizes the failed model through the caller", () => {
  const message = vi.fn(() => "setup failed");
  expect(firstRunModelFromBootstrap({ phase: "checking" }, message)).toEqual({ step: "checking" });
  expect(firstRunModelFromBootstrap({ phase: "creating" }, message)).toEqual({ step: "creating" });
  expect(firstRunModelFromBootstrap({ phase: "linking" }, message)).toBeUndefined();
  const error: BootstrapError = { ok: false, reason: "identity_exists" };
  expect(firstRunModelFromBootstrap({ phase: "failed", error }, message)).toEqual({ step: "error", message: "setup failed" });
  expect(message).toHaveBeenCalledExactlyOnceWith(error);
});

it("maps a ready peer to done without a backup or restore step", async () => {
  const bootstrap = createBootstrap(createBootstrapTestPorts("nancy").ports);
  await bootstrap.open();
  await bootstrap.createIdentity({ name: "nancy" });
  const state = bootstrap.state();
  if (state.phase !== "ready") throw new Error("expected a ready peer");
  try {
    expect(firstRunModelFromBootstrap(state, vi.fn())).toEqual({ step: "done" });
  } finally {
    await state.peer.close();
  }
});
