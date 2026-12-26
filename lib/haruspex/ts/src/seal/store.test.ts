import "fake-indexeddb/auto";
import { describe, it } from "vitest";

import { createIndexedDbSealStore } from "./idb.js";
import { createMemorySealStore, runSealStoreSuite } from "./memory.js";

describe("seal store conformance", () => {
  it("memory", () => runSealStoreSuite(createMemorySealStore()));
  it("indexeddb", () => runSealStoreSuite(createIndexedDbSealStore("seal-store-conformance")));
});
