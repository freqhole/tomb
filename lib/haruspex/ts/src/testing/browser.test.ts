import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";

import * as browser from "./browser.js";
import * as node from "./index.js";

describe("browser testing entry", () => {
  it("shares its fixture exports with the node entry", () => {
    expect(browser.addFriendStage.nancy.person).toBe(browser.storyPeople.sluggo);
    expect(browser.makeFriendDirectoryEntry().username).toBe("alice");
    for (const [name, value] of Object.entries(browser)) {
      expect(node[name as keyof typeof browser]).toBe(value);
    }
    expect(node.createFakeEndpointAdapter).toBeTypeOf("function");
    expect(node.loadProtocolFixture).toBeTypeOf("function");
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
          input: fileURLToPath(new URL("./browser.ts", import.meta.url)),
          preserveEntrySignatures: "strict",
          treeshake: false,
        },
      },
    })).resolves.toBeDefined();
  });
});
