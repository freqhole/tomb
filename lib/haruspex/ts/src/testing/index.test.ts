import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";

import * as browser from "./index.js";
import * as vitestOnly from "./vitest.js";

describe("testing entries", () => {
  it("export disjoint names", () => {
    expect(browser.addFriendStage.nancy.person).toBe(browser.storyPeople.sluggo);
    expect(browser.makeFriendDirectoryEntry().username).toBe("alice");
    expect(Object.keys(browser).filter((name) => name in vitestOnly)).toEqual([]);
    expect(vitestOnly.createFakeEndpointAdapter).toBeTypeOf("function");
    expect(vitestOnly.loadProtocolFixture).toBeTypeOf("function");
  });

  it("bundles all browser exports without vitest or node builtins", async () => {
    await expect(build({
      configFile: false,
      logLevel: "silent",
      plugins: [{
        name: "reject-node-test-dependencies",
        resolveId(source) {
          if (source === "vitest" || source.startsWith("node:")) {
            throw new Error(`browser testing entry imports ${source}`);
          }
        },
      }],
      build: {
        write: false,
        rollupOptions: {
          input: fileURLToPath(new URL("./index.ts", import.meta.url)),
          preserveEntrySignatures: "strict",
          treeshake: false,
        },
      },
    })).resolves.toBeDefined();
  });
});
