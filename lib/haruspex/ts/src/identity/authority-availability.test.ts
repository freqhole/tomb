import { describe, expect, it } from "vitest";

import * as identity from "./index.js";

describe("identity authority availability", () => {
  it("does not expose document admission before it can enforce the authority contract", () => {
    expect(identity).not.toHaveProperty("admitIdentityDocument");
    expect(identity).not.toHaveProperty("identityDocumentSignatureValid");
    expect(identity).not.toHaveProperty("inspectUntrustedChainLink");
  });
});
