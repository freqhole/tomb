import "fake-indexeddb/auto";
import { describe, it } from "vitest";

import { createIndexedDbSealStore } from "./idb.js";
import { createMemorySealStore } from "./memory.js";
import { runSealStoreSuite } from "../testing/conformance/seal.js";

describe("seal store conformance", () => {
  it("memory", () => runSealStoreSuite(createMemorySealStore()));
  it("indexeddb", () => runSealStoreSuite(createIndexedDbSealStore("seal-store-conformance")));
});
