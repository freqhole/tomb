// pure format verification only: no feature negotiation, writes or role grants.
import type { DeviceOp, DeviceSet, IdentityRef } from "../devices/ops.js";
import {
  deriveSuccessionDeviceSet, DeviceHistoryTooLong, DeviceRulesTooNew, hasDeviceOpProof, successionAnchor,
} from "../devices/replay/index.js";
import { deviceOpId } from "../devices/statement.js";
import { canonicalJson } from "../record/canonical.js";
import { parsePeerKey, type PeerKey } from "./foundation/index.js";
import type { Signature } from "./signing.js";
import { isSignature, verifySignature } from "./verify-signature.js";

export const IDENTITY_SUCCESSION_ENABLED = false;
export const SUCCESSION_DOMAIN = "haruspex/identity-succession/v1";

/** each entry gives the minimum level and whether protected recovery is also required. */
export const CARRY_OVER = {
  friend_continuity: [0, false],
  pair_chat_routing: [0, false],
  earlier_conversation: [0, false],
  app_viewer: [0, false],
  app_member: [0, false],
  group_member: [0, false],
  app_admin: [1, false],
  group_admin: [1, false],
  group_owner: [1, false],
  app_root: [1, true],
  group_founder: [1, true],
  blocked: null,
} as const;

/** mirrors the Rust statement and envelope; device keys use their canonical wire strings. */
export interface SuccessionStatement {
  readonly domain: typeof SUCCESSION_DOMAIN;
  readonly v: 1;
  readonly source: IdentityRef;
  readonly source_frontier: readonly string[];
  readonly source_signers: readonly PeerKey[];
  readonly target: IdentityRef;
  readonly target_frontier: readonly string[];
  readonly target_device: PeerKey;
  readonly nonce: string;
  readonly not_after: number;
}

export interface SuccessionEvidence {
  readonly scheme: string;
  readonly v: number;
  readonly [field: string]: unknown;
}

export interface SuccessionEnvelope {
  readonly statement: SuccessionStatement;
  readonly source_sigs: readonly Signature[];
  readonly target_sig: Signature;
  readonly evidence: readonly SuccessionEvidence[];
}

/** `accepted` is level 0 only: non-role continuity, never permission to move a role. */
export type SuccessionVerdict =
  | "accepted" | "malformed" | "id_mismatch" | "bad_signature" | "signer_not_active"
  | "frontier_behind" | "anchor_not_standing" | "succession_conflict" | "not_finalized";

function object(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function key(text: unknown): text is PeerKey {
  if (typeof text !== "string") return false;
  const parsed = parsePeerKey(text);
  return parsed.ok && parsed.peer_key === text;
}

function nonemptyUnique<T>(value: unknown, item: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.length > 0 && [...value].every(item) && new Set(value).size === value.length;
}

const text = (value: unknown): value is string => typeof value === "string";
const unsigned = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function successionStatementBytes(statement: unknown): Uint8Array | undefined {
  if (!object(statement) || !exact(statement, [
    "domain", "v", "source", "source_frontier", "source_signers", "target",
    "target_frontier", "target_device", "nonce", "not_after",
  ])) return;
  const { domain, v, source, source_frontier, source_signers, target, target_frontier, target_device, nonce, not_after } = statement;
  if (domain !== SUCCESSION_DOMAIN || v !== 1 || !key(source) || !key(target) || source === target ||
      !key(target_device) || !nonemptyUnique(source_frontier, text) || !nonemptyUnique(target_frontier, text) ||
      !nonemptyUnique(source_signers, key) || !text(nonce) || !nonce || !unsigned(not_after)) return;
  try { return canonicalJson(statement); } catch { return; }
}

function envelopeShape(envelope: unknown): envelope is SuccessionEnvelope {
  const signature = (value: unknown): value is Signature =>
    object(value) && exact(value, ["suite", "value"]) && isSignature(value);
  if (!object(envelope) || !exact(envelope, ["statement", "source_sigs", "target_sig", "evidence"]) ||
    !Array.isArray(envelope.source_sigs) || ![...envelope.source_sigs].every(signature) ||
    !signature(envelope.target_sig) || !Array.isArray(envelope.evidence) ||
    ![...envelope.evidence].every(item => object(item) && Object.hasOwn(item, "scheme") && Object.hasOwn(item, "v") &&
      text(item.scheme) && unsigned(item.v) && item.v <= 0xffffffff)) return false;
  try { canonicalJson(envelope.evidence); } catch { return false; }
  return true;
}

function frontier(ops: readonly DeviceOp[], heads: readonly string[]): DeviceOp[] | undefined {
  const byId = new Map(ops.map(op => [op.id, op]));
  const pending = [...heads];
  const seen = new Set<string>();
  const result: DeviceOp[] = [];
  for (const id of pending) {
    if (seen.has(id)) continue;
    const op = byId.get(id);
    if (!op) return;
    seen.add(id);
    pending.push(...op.statement.deps);
    result.push(op);
  }
  return result;
}

function sameFrontier(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return a.length === b.length && set.size === b.length && b.every(id => set.has(id));
}

const active = (set: DeviceSet, key: PeerKey) =>
  !set.retired && set.devices.some(device => device.key === key && device.status === "active");

/** inspect without enabling succession; the ceremony deadline is not a proof expiry. */
export async function verifySuccession(
  id: string, envelope: unknown, sourceOps: readonly DeviceOp[], targetOps: readonly DeviceOp[], previouslyHonored = false,
): Promise<SuccessionVerdict> {
  if (!envelopeShape(envelope)) return "malformed";
  const { statement, source_sigs, target_sig } = envelope;
  const bytes = successionStatementBytes(statement);
  if (!bytes) return "malformed";
  if (deviceOpId(bytes) !== id) return "id_mismatch";
  if (statement.source_signers.length !== source_sigs.length ||
      !(await Promise.all(statement.source_signers.map((signer, i) => verifySignature(signer, bytes, source_sigs[i])))).every(Boolean) ||
      !await verifySignature(statement.target_device, bytes, target_sig)) return "bad_signature";

  const preview = { id, signers: statement.source_signers };
  const check = async (identity: IdentityRef, ops: readonly DeviceOp[], heads: readonly string[]) => {
    const proved: DeviceOp[] = [];
    for (const op of ops) {
      if (op.statement.identity === identity && await hasDeviceOpProof(op)) proved.push(op);
    }
    const history = frontier(proved, heads);
    if (!history) return;
    try {
      const at = await deriveSuccessionDeviceSet(identity, history, preview);
      if (sameFrontier(at.heads, heads)) return { at, proved, seen: new Set(history.map(op => op.id)) };
    } catch (error) {
      if (!(error instanceof DeviceRulesTooNew || error instanceof DeviceHistoryTooLong)) throw error;
    }
  };
  const sourceAt = await check(statement.source, sourceOps, statement.source_frontier);
  const targetAt = await check(statement.target, targetOps, statement.target_frontier);
  if (!sourceAt || !targetAt) return "frontier_behind";
  if (!statement.source_signers.every(signer => active(sourceAt.at, signer)) ||
      !active(targetAt.at, statement.target_device)) return "signer_not_active";

  const log = async (identity: IdentityRef, ops: readonly DeviceOp[], proved: readonly DeviceOp[]) => {
    try {
      const set = await deriveSuccessionDeviceSet(identity, ops, preview);
      const rejected = new Map(set.rejected.map(({ id, reason }) => [id, reason]));
      const degraded = new Set(set.degraded);
      const valid = proved.filter(op => !rejected.has(op.id));
      const standing = new Map(valid.flatMap(op => {
        const anchor = successionAnchor(op.statement);
        return anchor && !degraded.has(op.id) ? [[op.id, { op, anchor }] as const] : [];
      }));
      const unresolvedTerminal = proved.some(({ id, statement }) =>
        rejected.get(id) === "unknown_dependency" && successionAnchor(statement)?.target !== undefined);
      return { valid, standing, degraded, unresolvedTerminal, retired: set.retired };
    } catch (error) {
      if (!(error instanceof DeviceRulesTooNew || error instanceof DeviceHistoryTooLong)) throw error;
    }
  };
  const source = await log(statement.source, sourceOps, sourceAt.proved);
  const target = await log(statement.target, targetOps, targetAt.proved);
  if (!source || !target) return "frontier_behind";
  for (const { standing } of [source, target]) {
    if ([...standing.values()].some(({ anchor }) => anchor.target !== undefined) && standing.size > 1) {
      return "succession_conflict";
    }
  }
  let sourceAnchor = false;
  for (const op of source.valid) {
    const anchor = successionAnchor(op.statement);
    if (anchor?.id !== id || anchor.target !== statement.target ||
        !sameFrontier(op.statement.deps, statement.source_frontier) ||
        !statement.source_signers.includes(op.statement.by)) continue;
    if (source.degraded.has(op.id)) return previouslyHonored ? "succession_conflict" : "anchor_not_standing";
    sourceAnchor = true;
  }
  if (source.valid.some(op => !successionAnchor(op.statement)?.target && !sourceAt.seen.has(op.id))) return "frontier_behind";
  if (!sourceAnchor || ![...target.standing.values()].some(({ op, anchor }) =>
    anchor.id === id && !anchor.target && op.statement.key === statement.source)) return "not_finalized";
  if (target.retired) return "signer_not_active";
  return source.unresolvedTerminal || target.unresolvedTerminal ? "frontier_behind" : "accepted";
}
