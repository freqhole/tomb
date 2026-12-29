// @vitest-environment jsdom

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger, refreshLogFilters, setLogSink, shortId } from "./log.js";

afterEach(() => {
  setLogSink(undefined);
  window.localStorage.clear();
  window.history.replaceState({}, "", "/");
  refreshLogFilters();
  vi.restoreAllMocks();
});

function codesIn(text: string, file: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = new Map<string, string>();
  const codes: string[] = [];
  function collect(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === "logger") {
      const namespace = node.initializer.arguments[0];
      if (!namespace || !ts.isStringLiteral(namespace) || !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(namespace.text)) {
        throw new Error(`${file}: logger namespace must be literal`);
      }
      names.set(node.name.text, namespace.text);
    }
    ts.forEachChild(node, collect);
  }
  function check(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isCallExpression(node.expression.expression) &&
        node.expression.expression.expression.getText(source) === "logger") {
      throw new Error(`${file}: bind logger before use`);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        ["debug", "info", "warn", "error"].includes(node.expression.name.text)) {
      const identifier = node.expression.expression.text;
      const namespace = names.get(identifier);
      if (identifier === "log" && !namespace) throw new Error(`${file}: logger namespace missing`);
      if (namespace) {
        const [event, message] = node.arguments;
        if (!event || !ts.isStringLiteral(event) || !/^[a-z][a-z0-9-]*$/.test(event.text)) {
          throw new Error(`${file}: logger event must be literal`);
        }
        if (!message || !ts.isStringLiteral(message) || !/^[a-z][a-z0-9 .,':-]*$/.test(message.text)) {
          throw new Error(`${file}: logger message must be lowercase literal`);
        }
        codes.push(`${namespace}.${event.text}`);
      }
    }
    ts.forEachChild(node, check);
  }
  collect(source);
  check(source);
  return codes;
}

function checkUnique(codes: string[]) {
  if (new Set(codes).size !== codes.length) throw new Error("duplicate logging code");
}

describe("logging", () => {
  it("defaults to warn and formats safe fields through the replaceable sink", () => {
    const sink = vi.fn();
    setLogSink(sink);
    const log = logger("peer.chat");
    log.warn("history", "chat failed", { reason: "failed", attempt: 2 });
    log.debug("open", "opening chat");
    expect(sink).toHaveBeenCalledExactlyOnceWith("warn", '[hx peer.chat.history] chat failed {"reason":"failed","attempt":2}');
  });

  it("filters by namespace segment, with query overriding storage", () => {
    window.localStorage.setItem("log", "*=silent");
    window.history.replaceState({}, "", "/?log=chat=debug,peer.chat.send=error");
    refreshLogFilters();
    const sink = vi.fn();
    setLogSink(sink);
    logger("peer.chat.receive").debug("open", "opening chat");
    logger("peer.chat.send").warn("refused", "chat refused");
    logger("peer.profile").warn("failed", "profile failed");
    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenCalledWith("debug", "[hx peer.chat.receive.open] opening chat");
    expect(sink).toHaveBeenCalledWith("warn", "[hx peer.profile.failed] profile failed");
  });

  it("uses stored filters and drops unsafe field values", () => {
    window.localStorage.setItem("log", "chat=debug");
    refreshLogFilters();
    const sink = vi.fn();
    setLogSink(sink);
    logger("peer.chat").debug("stage", "checking chat", { reason: "secret message", attempt: Infinity, status: "retry" });
    expect(sink).toHaveBeenCalledExactlyOnceWith("debug", '[hx peer.chat.stage] checking chat {"status":"retry"}');
  });

  it("does not let a failing sink interrupt the caller", () => {
    setLogSink(() => { throw new Error("sink failed"); });
    expect(() => logger("peer.chat").warn("sink", "chat failed")).not.toThrow();
  });

  it("shortens diagnostic ids without coercing or logging malformed values", () => {
    const id = "ABCDEF1234567890";
    expect(shortId(id)).toBe("abcdef12");
    expect(shortId(`chat-thread:${id}`)).toBe("abcdef12");
    expect(shortId(`ed25519-v1:${id.repeat(4)}`)).toBe("abcdef12");
    expect(shortId("chat-thread:abcdef12 secret")).toBeUndefined();
    expect(shortId("unknown:abcdef1234567890")).toBeUndefined();
    expect(shortId({ toString() { throw new Error("must not coerce"); } })).toBeUndefined();
  });

  it("rejects missing and dynamic codes and messages", () => {
    expect(() => codesIn('const log = logger("chat"); log.warn(reason, "failed")', "example.ts")).toThrow();
    expect(() => codesIn('const log = logger("chat"); log.warn("failed")', "example.ts")).toThrow();
    expect(() => codesIn('const log = logger(name);', "example.ts")).toThrow();
    expect(() => codesIn('logger("chat").warn("failed", "failed")', "example.ts")).toThrow();
    expect(() => checkUnique(codesIn('const log = logger("chat"); log.warn("x", "failed"); log.error("x", "failed")', "example.ts"))).toThrow();
  });

  it("uses unique literal codes and messages throughout source", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)));
    const files: string[] = [];
    const visit = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) visit(path);
        else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) files.push(path);
      }
    };
    visit(root);
    const codes = files.flatMap(file => codesIn(readFileSync(file, "utf8"), file));
    expect(codes.length).toBeGreaterThan(0);
    expect(() => checkUnique(codes)).not.toThrow();
  }, 30_000);
});
