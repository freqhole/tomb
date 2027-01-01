import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import ts from "typescript";

const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const source = readFileSync(new URL("./capture.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function containsSecret(value, secret, seen = new WeakSet()) {
  const bytes = Array.from(secret);
  if (typeof value === "string") {
    return [
      Buffer.from(secret).toString("base64url"),
      Buffer.from(secret).toString("base64"),
      String.fromCharCode(...bytes),
      JSON.stringify(bytes),
      bytes.join(","),
    ].some((representation) => value.includes(representation));
  }
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value) && value.some((_, offset) => bytes.every((byte, index) => value[offset + index] === byte))) {
    return true;
  }
  if (ArrayBuffer.isView(value) || Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
    const view = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value);
    return view.some((_, offset) => bytes.every((byte, index) => view[offset + index] === byte));
  }
  if (Object.prototype.toString.call(value) === "[object Error]" && containsSecret(value.message, secret, seen)) {
    return true;
  }
  return Object.values(value).some((item) => containsSecret(item, secret, seen));
}

for (const [kind, mode] of ["array buffer", "typed array", "absent"].flatMap(
  (kind) => ["random", "authorization"].map((mode) => [kind, mode]),
)) {
  test(`assertion output redacts PRF when ${kind} with ${mode} challenge`, async () => {
    const dom = new JSDOM(html, { url: "http://localhost:4177/", runScripts: "outside-only" });
    const { window } = dom;
    window.TextEncoder = TextEncoder;
    window.TextDecoder = TextDecoder;
    const consoleCalls = [];
    for (const method of ["log", "info", "warn", "error", "debug"]) {
      window.console[method] = (...args) => { consoleCalls.push(args); };
    }
    Object.defineProperty(window.crypto, "subtle", { value: webcrypto.subtle });
    window.localStorage.setItem("haruspex-capture-credential", JSON.stringify({
      credential_id: "AQ",
      public_key_spki: "Ag",
    }));

    const secret = window.Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    Object.defineProperty(window.navigator, "credentials", {
      value: {
        get: async ({ publicKey }) => ({
          rawId: window.Uint8Array.from([1]).buffer,
          response: {
            authenticatorData: new window.Uint8Array(37).buffer,
            clientDataJSON: new TextEncoder().encode(JSON.stringify({
              type: "webauthn.get",
              challenge: Buffer.from(publicKey.challenge).toString("base64url"),
              origin: "http://localhost:4177",
            })).buffer,
            signature: window.Uint8Array.from([3]).buffer,
          },
          getClientExtensionResults: () => kind === "absent" ? {} : {
            prf: { results: { first: kind === "array buffer" ? secret.buffer : secret } },
          },
        }),
      },
    });
    let copied = "";
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: async (text) => { copied = text; } },
    });
    const codec = {
      arrayBufferToBase64: (value) => Buffer.from(value).toString("base64url"),
      base64ToUint8Array: (value) => window.Uint8Array.from(Buffer.from(value, "base64url")),
    };
    window.Function("require", "exports", compiled)(() => codec, {});
    window.document.getElementById("challenge-mode").value = mode;
    window.document.getElementById("get").click();
    for (let attempt = 0; attempt < 30 && !window.document.getElementById("output").value; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const output = window.document.getElementById("output").value;
    let captured;
    try {
      captured = JSON.parse(output);
    } catch {
      throw new Error("assertion output is not valid JSON");
    }
    assert.equal(captured.prf_first, null);
    if (mode === "authorization") {
      assert.ok(captured.challenge === createHash("sha256").update("{}").digest("base64url"), "authorization challenge matches");
    }
    const status = window.document.getElementById("status").textContent;
    assert.ok(new RegExp(`PRF result present: ${kind !== "absent"}`).test(status), "status reports PRF presence");
    window.document.getElementById("copy").click();
    await new Promise(setImmediate);
    assert.ok(copied === output, "clipboard contains the rendered output");
    for (const [name, value] of [
      ["output", output],
      ["clipboard", copied],
      ["storage", window.localStorage.getItem("haruspex-capture-credential")],
      ["status", status],
      ["copy status", window.document.getElementById("status").textContent],
      ["console", consoleCalls],
    ]) {
      assert.ok(!containsSecret(value, secret), `${name} does not expose PRF bytes`);
    }
    dom.window.close();
  });
}

test("settings report creation choices and the get verification choice", async () => {
  const dom = new JSDOM(html, { url: "http://localhost:4177/", runScripts: "outside-only" });
  const { window } = dom;
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  let creationSelection;
  let assertionUv;
  Object.defineProperty(window.navigator, "credentials", {
    value: {
      create: async ({ publicKey }) => {
        creationSelection = publicKey.authenticatorSelection;
        return {
          rawId: new window.Uint8Array([1]).buffer,
          authenticatorAttachment: "platform",
          response: {
            getPublicKey: () => new window.Uint8Array([2]).buffer,
            getTransports: () => ["internal"],
          },
          getClientExtensionResults: () => ({}),
        };
      },
      get: async ({ publicKey }) => {
        assertionUv = publicKey.userVerification;
        return {
          rawId: new window.Uint8Array([1]).buffer,
          response: {
            authenticatorData: new window.Uint8Array(37).buffer,
            clientDataJSON: new TextEncoder().encode(JSON.stringify({
              type: "webauthn.get",
              challenge: Buffer.from(publicKey.challenge).toString("base64url"),
              origin: "http://localhost:4177",
            })).buffer,
            signature: new window.Uint8Array([3]).buffer,
          },
          getClientExtensionResults: () => ({}),
        };
      },
    },
  });
  const codec = {
    arrayBufferToBase64: (value) => Buffer.from(value).toString("base64url"),
    base64ToUint8Array: (value) => window.Uint8Array.from(Buffer.from(value, "base64url")),
  };
  window.Function("require", "exports", compiled)(() => codec, {});
  window.document.getElementById("attachment").value = "platform";
  window.document.getElementById("uv").value = "required";
  window.document.getElementById("create").click();
  await new Promise(setImmediate);
  let choices = window.document.getElementById("choices").textContent;
  assert.match(choices, /create authenticator choice: platform/);
  assert.match(choices, /create user verification: required/);
  assert.equal(creationSelection.authenticatorAttachment, "platform");
  assert.equal(creationSelection.userVerification, "required");

  window.document.getElementById("attachment").value = "cross-platform";
  window.document.getElementById("uv").value = "discouraged";
  window.document.getElementById("get").click();
  await new Promise(setImmediate);
  choices = window.document.getElementById("choices").textContent;
  assert.match(choices, /create authenticator choice: platform/);
  assert.match(choices, /create user verification: required/);
  assert.match(choices, /get user verification: discouraged/);
  assert.match(choices, /authenticator choice applies only to create/);
  assert.equal(assertionUv, "discouraged");
  dom.window.close();
});

test("random challenge is freshly requested for every assertion", async () => {
  const dom = new JSDOM(html, { url: "http://localhost:4177/", runScripts: "outside-only" });
  const { window } = dom;
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  window.localStorage.setItem("haruspex-capture-credential", JSON.stringify({
    credential_id: "AQ",
    public_key_spki: "Ag",
  }));
  const lengths = [];
  Object.defineProperty(window.crypto, "getRandomValues", {
    value: (bytes) => {
      lengths.push(bytes.length);
      bytes.fill(lengths.length);
      return bytes;
    },
  });
  const challenges = [];
  Object.defineProperty(window.navigator, "credentials", {
    value: {
      get: async ({ publicKey }) => {
        challenges.push(Array.from(publicKey.challenge));
        return {
          rawId: new window.Uint8Array([1]).buffer,
          response: {
            authenticatorData: new window.Uint8Array(37).buffer,
            clientDataJSON: new TextEncoder().encode(JSON.stringify({
              type: "webauthn.get",
              challenge: Buffer.from(publicKey.challenge).toString("base64url"),
              origin: "http://localhost:4177",
            })).buffer,
            signature: new window.Uint8Array([3]).buffer,
          },
          getClientExtensionResults: () => ({}),
        };
      },
    },
  });
  const codec = {
    arrayBufferToBase64: (value) => Buffer.from(value).toString("base64url"),
    base64ToUint8Array: (value) => window.Uint8Array.from(Buffer.from(value, "base64url")),
  };
  window.Function("require", "exports", compiled)(() => codec, {});
  window.document.getElementById("challenge-mode").value = "random";
  window.document.getElementById("get").click();
  await new Promise(setImmediate);
  window.document.getElementById("get").click();
  await new Promise(setImmediate);
  assert.ok(lengths.length === 2 && lengths.every((length) => length === 32), "two 32-byte random requests were made");
  assert.ok(
    challenges.length === 2 &&
    challenges[0].length === 32 && challenges[0].every((byte) => byte === 1) &&
    challenges[1].length === 32 && challenges[1].every((byte) => byte === 2),
    "each assertion receives its own generated challenge",
  );
  dom.window.close();
});
