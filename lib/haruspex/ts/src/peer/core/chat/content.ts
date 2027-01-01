// chat content v2: what travels inside the seal under `haruspex:chat`. ids are derived from the
// authenticated sender and the content nonce, threads from the sealed pair; neither is trusted
// from the body.

import { blake3 } from "@noble/hashes/blake3.js";
import { DEFAULT_RECORD_LIMITS, measureJson } from "../../../record/extra.js";
import type { PeerKey } from "../../../identity/index.js";
import { CHAT_EDIT_MAX, CHAT_EXT_MAX } from "../../chat.js";

export { CHAT_EDIT_MAX };

export const CHAT_CONTENT_MAX = 32 * 1024;
export const CHAT_QUOTE_MAX = 140;
export const CHAT_REACTIONS_PER_SENDER = 16;
export const CHAT_REGISTERS_PER_SENDER = 32;
const CHAT_REACTION_KEY_MAX = 64;
const CHAT_NEEDS_MAX = 8;
const CHAT_TAG_MAX = 32;
const VERSION = 2;
const KNOWN_NEEDS: readonly string[] = ["ext"];

const encoder = new TextEncoder();
// a leading byte order mark is not JSON, as in the Rust reader.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function derived(domain: string, left: string, right: string): string {
  const parts = [encoder.encode(domain), new Uint8Array([0]), encoder.encode(left), new Uint8Array([0]), encoder.encode(right)];
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return hex(blake3(joined)).slice(0, 32);
}

export const id = (sender: PeerKey, nonce: string): string => derived("haruspex/chat-id/v1", sender, nonce);

/** the id of a local friendship line: one per thread, line and moment. */
export const friendshipId = (thread: string, text: string, at: number): string =>
  derived("haruspex/chat-friendship/v1", thread, `${text}:${at}`);

export function pairThread(a: PeerKey, b: PeerKey): string {
  const [first, second] = a <= b ? [a, b] : [b, a];
  return derived("haruspex/chat-thread/v1", first, second);
}

export type Ext = Readonly<Record<string, unknown>>;
export interface Reply { readonly to: string; readonly quote?: string }
export type Kind =
  | { readonly kind: "text"; readonly text: string; readonly reply?: Reply }
  | { readonly kind: "react"; readonly to: string; readonly key: string; readonly on: boolean }
  | { readonly kind: "edit"; readonly of: string; readonly rev: number; readonly text: string }
  | { readonly kind: "delete"; readonly of: string }
  | { readonly kind: "read"; readonly to: string };

export type ChatContent = {
  readonly v: typeof VERSION;
  readonly nonce: string;
  readonly at: number;
  readonly needs?: readonly string[];
  readonly ext?: Ext;
} & Kind;

export type Parsed =
  | { readonly type: "dropped" }
  | { readonly type: "unknown" }
  | { readonly type: "known"; readonly content: ChatContent };

const dropped: Parsed = { type: "dropped" };
const unknown: Parsed = { type: "unknown" };

/** the id a content edits, deletes, reacts to or marks read; none for text. */
export function target(content: Kind, sender: PeerKey): string | undefined {
  switch (content.kind) {
    case "text": return undefined;
    case "edit": case "delete": return id(sender, content.of);
    case "react": case "read": return content.to;
  }
}

export function textContent(nonce: string, at: number, text: string): Extract<ChatContent, { kind: "text" }> {
  return { v: VERSION, nonce, at, kind: "text", text };
}

/** the wire bytes, in the field order the Rust encoder writes. */
export function encode(content: ChatContent): Uint8Array {
  const { v, nonce, at, needs, ext, ...kind } = content;
  const bytes = encoder.encode(JSON.stringify({
    v, nonce, at, ...(needs && needs.length > 0 && { needs }), ...(ext && { ext }), ...kind,
  }));
  if (bytes.length > CHAT_CONTENT_MAX) throw new Error("encoded chat content exceeds its byte limit");
  return bytes;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
export const hexId = (value: unknown): value is string => isString(value) && /^[0-9a-f]{32}$/.test(value);
const chars = (text: string) => [...text].length;
const blank = (text: string) => /^\p{White_Space}*$/u.test(text);
export const validReactionKey = (key: string) =>
  encoder.encode(key).length <= CHAT_REACTION_KEY_MAX && !blank(key) && !/\p{Cc}/u.test(key);
const tag = (value: unknown): value is string => isString(value) && chars(value) >= 1 && chars(value) <= CHAT_TAG_MAX;

function safeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

export function parse(body: Uint8Array, textMax: number): Parsed {
  if (body.length > CHAT_CONTENT_MAX) return dropped;
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(body));
  } catch {
    return dropped;
  }
  return isObject(value) ? parseValue(value, textMax) ?? dropped : dropped;
}

function parseValue(value: Record<string, unknown>, textMax: number): Parsed | undefined {
  const version = value.v;
  if (typeof version !== "number" || !Number.isInteger(version)) return;
  if (version !== VERSION) return version > VERSION ? unknown : undefined;
  const { kind, nonce } = value;
  const at = safeInteger(value.at);
  if (!isString(kind) || at === undefined || !hexId(nonce) || at < 0 || !tag(kind)) return;
  let needs: string[] | undefined;
  if ("needs" in value) {
    if (!Array.isArray(value.needs) || value.needs.length > CHAT_NEEDS_MAX || !value.needs.every(tag)) return;
    needs = value.needs as string[];
    if (needs.some((name) => !KNOWN_NEEDS.includes(name))) return unknown;
  }
  if (!["text", "react", "edit", "delete", "read"].includes(kind)) return unknown;
  let ext: Ext | undefined;
  if ("ext" in value) {
    if (!isObject(value.ext)) return;
    const size = measureJson(value.ext);
    if (size.bytes > CHAT_EXT_MAX || size.depth > DEFAULT_RECORD_LIMITS.maxDepth) return;
    ext = value.ext;
  }
  const head = { v: VERSION, nonce, at, ...(needs && needs.length > 0 && { needs }), ...(ext && { ext }) } as const;
  const validText = (text: unknown): text is string => isString(text) && !blank(text) && chars(text) <= textMax;
  switch (kind) {
    case "text": {
      const { text, reply } = value;
      if (!validText(text)) return;
      if (!("reply" in value)) return known({ ...head, kind, text });
      if (!isObject(reply) || !hexId(reply.to)) return;
      if (!("quote" in reply)) return known({ ...head, kind, text, reply: { to: reply.to } });
      if (!isString(reply.quote) || chars(reply.quote) > CHAT_QUOTE_MAX) return;
      return known({ ...head, kind, text, reply: { to: reply.to, quote: reply.quote } });
    }
    case "react": {
      const { to, key, on } = value;
      if (!hexId(to) || !isString(key) || typeof on !== "boolean") return;
      if (!validReactionKey(key)) return;
      return known({ ...head, kind, to, key, on });
    }
    case "edit": {
      const { of, text } = value;
      const rev = safeInteger(value.rev);
      if (rev === undefined || rev < 1 || rev > CHAT_EDIT_MAX || !hexId(of) || !validText(text)) return;
      return known({ ...head, kind, of, rev, text });
    }
    case "delete":
      return hexId(value.of) ? known({ ...head, kind, of: value.of }) : undefined;
    case "read":
      return hexId(value.to) ? known({ ...head, kind, to: value.to }) : undefined;
  }
}

const known = (content: ChatContent): Parsed => ({ type: "known", content });

/** the body's nonce when it has a valid one, else the hash of the raw bytes. */
export function nonceOf(body: Uint8Array): string {
  try {
    const value: unknown = JSON.parse(decoder.decode(body));
    if (isObject(value) && hexId(value.nonce)) return value.nonce;
  } catch {
    // fall through to the body hash.
  }
  return hex(blake3(body));
}
