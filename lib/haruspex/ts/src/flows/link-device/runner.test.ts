import { describe, expect, it, vi } from "vitest";
import { createLinkDeviceFlow, type LinkDeviceFlowDeps } from "./runner.js";

function makeDeps(overrides: Partial<LinkDeviceFlowDeps> = {}): LinkDeviceFlowDeps {
  return {
    whoami: vi.fn(async () => false),
    linkNode: vi.fn(async () => {}),
    login: vi.fn(async () => ({ success: true })),
    register: vi.fn(async () => ({ success: true })),
    localNodeId: vi.fn(() => "local-node"),
    ...overrides,
  };
}

describe("createLinkDeviceFlow", () => {
  it("links directly when already signed in", async () => {
    const deps = makeDeps({ whoami: vi.fn(async () => true) });
    const flow = createLinkDeviceFlow(deps, { linkNodeId: "external-node" });

    await flow.checkExistingAuth();

    expect(deps.linkNode).toHaveBeenCalledWith("external-node");
    expect(flow.state()).toMatchObject({
      stage: "success",
      linkedNodeId: "external-node",
      localNodeId: "local-node",
    });
  });

  it("authenticates with the selected mode and then links", async () => {
    const deps = makeDeps();
    const flow = createLinkDeviceFlow(deps, { linkNodeId: "external-node" });
    await flow.checkExistingAuth();
    flow.setMode("login");

    await flow.submit(" alice ", "");

    expect(deps.login).toHaveBeenCalledWith("alice");
    expect(deps.linkNode).toHaveBeenCalledWith("external-node");
    expect(flow.state().stage).toBe("success");
  });

  it("reports failed linking and stays on the error stage", async () => {
    const deps = makeDeps({
      whoami: vi.fn(async () => true),
      linkNode: vi.fn(async () => {
        throw new Error("link denied");
      }),
    });
    const flow = createLinkDeviceFlow(deps, { linkNodeId: "external-node" });

    await flow.checkExistingAuth();

    expect(flow.state()).toMatchObject({ stage: "error", errorMsg: "link denied" });
  });
});
