// no-plaintext-chat-path: the ts twin of rust's `no_plaintext_chat_path` (rust/tests/architecture/plaintext.rs).
// a chat body reaches a carrier, the outbox or a relay only as ciphertext the seal port produced:
// only the seal and the sealed-item records may wrap bytes as `Ciphertext`, anything serialized
// in a function that hands items to a carrier is serialized inside a `.seal(` call, chat's core
// never names a transport or a relay, and its outbox drafts carry no text.

import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../../../", import.meta.url);
const sources = globSync("src/**/*.ts", { cwd: root }).map((path) => path.replaceAll("\\", "/"))
  .filter((path) => !/\.(test|d)\.ts$/.test(path)).sort();

const WRAP_ALLOWED = ["src/peer/chat.ts", "src/peer/core/chat/seal.ts", "src/peer/core/chat/records.ts"];

/** the code without `//` comments and block comments, so prose may name what code may not. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .split("\n").map((line) => line.replace(/(^|[^:"'`])\/\/.*$/, "$1")).join("\n");
}

/** the ranges inside each `.seal(` call's parentheses. */
function sealCalls(code: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const match of code.matchAll(/\.seal\(/g)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let at = start;
    while (at < code.length && depth > 0) {
      if (code[at] === "(") depth++;
      else if (code[at] === ")") depth--;
      at++;
    }
    ranges.push([start, at]);
  }
  return ranges;
}

function plaintextChatFindings(path: string, source: string): string[] {
  const code = codeOnly(source);
  const findings: string[] = [];
  if (!WRAP_ALLOWED.includes(path) && code.includes("ciphertextFromSealed(")) {
    findings.push(`${path}: wraps bytes as ciphertext outside the seal port`);
  }
  if (path !== "src/peer/chat.ts" && /as\s+Ciphertext\b/.test(code)) {
    findings.push(`${path}: casts to Ciphertext outside chat.ts`);
  }
  const serializers = path.startsWith("src/testing/") ? [/JSON\.stringify\(/g] : [/JSON\.stringify\(/g, /\.encode\(/g];
  code.split(/\bfunction\b/).forEach((segment, index) => {
    if (!segment.includes(".deliver(")) return;
    const sealed = sealCalls(segment);
    const bare = serializers.some((pattern) => [...segment.matchAll(pattern)]
      .some(({ index: at }) => !sealed.some(([start, end]) => at >= start && at < end)));
    if (bare) findings.push(`${path}: function #${index} serializes outside a .seal( call and delivers`);
  });
  if (path.startsWith("src/peer/core/chat/")) {
    if (/\b(transport|relay)/i.test(code)) findings.push(`${path}: chat core names a transport or a relay`);
    for (const match of code.matchAll(/outbox\.(insert|enqueue)\(/g)) {
      const [start, end] = sealCalls(`.seal(${code.slice(match.index + match[0].length)}`)[0];
      if (/\btext\b/.test(code.slice(match.index + match[0].length, match.index + match[0].length + end - start))) {
        findings.push(`${path}: a chat outbox draft carries text`);
      }
    }
  }
  return findings;
}

describe("no-plaintext-chat-path", () => {
  it("no chat body crosses a carrier, the outbox or a relay unsealed", () => {
    const findings = sources.flatMap((path) => plaintextChatFindings(path, readFileSync(new URL(path, root), "utf8")));
    expect(findings).toEqual([]);
  });

  it("the carrier envelope holds only addressing and ciphertext", () => {
    const chat = readFileSync(new URL("src/peer/chat.ts", root), "utf8");
    const body = /export interface ChatCarrierEnvelope \{([\s\S]*?)\n\}/.exec(codeOnly(chat))?.[1] ?? "";
    const fields = [...body.matchAll(/readonly (\w+): ([\w<>]+);/g)].map(([, name, type]) => [name, type]);
    expect(fields).toEqual([["to", "PeerKey"], ["device", "string"], ["out", "number"], ["sealed", "Ciphertext"]]);
  });

  it("the rules catch what they are for", () => {
    const carry = (body: string) => `async function carry(item) {\n${body}\n  await carrier.deliver(envelope);\n}`;
    expect(plaintextChatFindings("src/peer/core/chat/service.ts", carry(
      "const envelope = { sealed: ciphertextFromSealed(encoder.encode(JSON.stringify(content))) };",
    ))).toEqual([
      "src/peer/core/chat/service.ts: wraps bytes as ciphertext outside the seal port",
      "src/peer/core/chat/service.ts: function #1 serializes outside a .seal( call and delivers",
    ]);
    expect(plaintextChatFindings("src/peer/core/chat/service.ts", carry(
      "const items = await port.seal(to, type, encoder.encode(JSON.stringify(content)), now);",
    ))).toEqual([]);
    expect(plaintextChatFindings("src/peer/other.ts", "const sealed = bytes as Ciphertext;")).toHaveLength(1);
    expect(plaintextChatFindings("src/peer/core/chat/service.ts",
      "outbox.insert(tx, { id, kind, target, payloadRef: text });")).toHaveLength(1);
    expect(plaintextChatFindings("src/peer/core/chat/service.ts", "ctx.transport.dial(friend);")).toHaveLength(1);
    expect(plaintextChatFindings("src/peer/core/chat/service.ts", "// a transport is never named here")).toEqual([]);
  });
});
