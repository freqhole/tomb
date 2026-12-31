import type { VerifySignature } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import type { DeviceEntry, DeviceOp, DeviceOpStatement, DeviceSet, IdentityRef, OpRejection } from "../ops.js";
import { ReadyIds } from "../order.js";
import { understoodDeviceOp } from "../statement.js";
import { decide, steps, type Decision, type Steps } from "./backup.js";
import { inspect } from "./proof.js";
import { saw, successionAnchor, understood, type Event, type Preview } from "./view.js";

export { hasDeviceOpProof } from "./proof.js";
export { successionAnchor } from "./view.js";

export const DEVICE_RULES = 1;
export const MAX_DEVICE_HISTORY = 1024;

export class DeviceRulesTooNew extends Error {
  constructor(readonly identity: IdentityRef, readonly rules: number) {
    super(`identity ${identity} uses device rules ${rules}, newer than ${DEVICE_RULES}`);
    this.name = "DeviceRulesTooNew";
  }
}

export class DeviceHistoryTooLong extends Error {
  constructor(readonly identity: IdentityRef) {
    super(`device history for ${identity} exceeds ${MAX_DEVICE_HISTORY} operations`);
    this.name = "DeviceHistoryTooLong";
  }
}

const rank = (reason?: OpRejection) => reason === undefined ? 3 :
  reason === "bad_acceptance" ? 2 : reason === "bad_signature" ? 1 : 0;

function validate(statement: DeviceOpStatement, past: Decision): OpRejection | undefined {
  const { kind, by, key } = statement;
  const { statuses, standing, entries, dead, counted } = past;
  if (kind === "genesis") return;
  const retired = [...standing].some((event) => event.statement.kind === "identity_retired");
  const known = (target: IdentityRef) => statuses.has(target) || entries.has(target);
  const entry = entries.get(key);
  if (kind === "recover_key") {
    const arms = counted.filter(({ statement: s }) => s.kind === "add_backup_key" && s.key === by);
    const ended = counted.some(({ statement: s, index }) => (s.kind === "remove_key" && s.key === by) ||
      (s.kind === "add_backup_key" && s.key !== by && !arms.some(({ past }) => saw(past, index))));
    if (entries.get(by)?.status !== "armed" || ended || retired) return "signer_not_active";
    return known(key) ? "key_already_known" : undefined;
  }
  if (statuses.get(by)?.status !== "active") return "signer_not_active";
  if (!understoodDeviceOp(statement)) return;
  if (kind === "identity_retired") return;
  const target = statuses.get(key)?.status;
  if (kind === "add_backup_key") return retired ? "signer_not_active" : known(key) ? "key_already_known" : undefined;
  if (kind === "add_key") return known(key) ? "key_already_known" : undefined;
  if (kind === "restore_key") return target === "suspended" && !dead.has(key) ? undefined : "malformed";
  if (entry) return entry.status === "armed" ? undefined : "malformed";
  if (target !== "active" && target !== "suspended") return "malformed";
  for (const [other, { status }] of statuses) if (other !== key && status === "active") return;
  return "would_leave_no_devices";
}

export function deriveDeviceSet(
  identity: IdentityRef, ops: readonly DeviceOp[], verify: VerifySignature = verifySignature,
): Promise<DeviceSet> {
  return replay(identity, ops, verify);
}

export function deriveSuccessionDeviceSet(
  identity: IdentityRef, ops: readonly DeviceOp[], preview: Preview,
): Promise<DeviceSet> {
  return replay(identity, ops, verifySignature, preview);
}

async function replay(
  identity: IdentityRef, ops: readonly DeviceOp[], verify: VerifySignature, preview?: Preview,
): Promise<DeviceSet> {
  const size = new Set(ops.map(({ id }) => id)).size;
  if (size > MAX_DEVICE_HISTORY) throw new DeviceHistoryTooLong(identity);
  const candidates = new Map<string, Awaited<ReturnType<typeof inspect>>>();
  for (const op of ops) {
    if (candidates.has(op.id) && candidates.get(op.id)!.reason === undefined) continue;
    const next = await inspect(op, verify);
    const old = candidates.get(op.id);
    if (!old || rank(next.reason) > rank(old.reason)) candidates.set(op.id, next);
  }

  const ready = new ReadyIds();
  const following = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const rejected = new Map<string, OpRejection>();
  const newer = new Map<string, DeviceOpStatement>();
  for (const [id, { statement, reason }] of candidates) {
    if (reason) rejected.set(id, reason);
    else if (statement!.identity !== identity) rejected.set(id, "wrong_identity");
    else if (statement!.rules !== undefined && !(preview && successionAnchor(statement!))) newer.set(id, statement!);
    const deps = statement?.deps ?? [];
    if (deps.some((dep) => !candidates.has(dep)) && !rejected.has(id)) rejected.set(id, "unknown_dependency");
    remaining.set(id, deps.length);
    for (const dep of deps) {
      const children = following.get(dep);
      if (children) children.push(id);
      else following.set(dep, [id]);
    }
    if (!deps.length && !newer.has(id)) ready.push(id);
  }

  const held = new Set(newer.keys());
  for (const id of held) for (const child of following.get(id) ?? []) held.add(child);
  const pasts = new Map<string, { index: number; past: Uint32Array }>();
  const closed = new Map<string, Steps>();
  const valid: Event[] = [];
  const heads = new Set<string>();
  let index = 0;
  for (let id = ready.pop(); id !== undefined; id = ready.pop()) {
    if (held.has(id)) continue;
    remaining.delete(id);
    const { statement } = candidates.get(id)!;
    const past = new Uint32Array(Math.ceil(size / 32));
    for (const dep of statement?.deps ?? []) {
      const parent = pasts.get(dep)!;
      past[parent.index >>> 5] |= 1 << (parent.index & 31);
      for (let word = 0; word < past.length; word++) past[word] |= parent.past[word];
    }
    const entry = { index: index++, past };
    pasts.set(id, entry);
    if (!rejected.has(id) && statement) {
      const ancestors = valid.filter((event) => saw(past, event.index));
      const prior = statement.deps.map((dep) => closed.get(dep)).find((steps) => steps !== undefined);
      const decision = decide(identity, ancestors, preview, prior);
      const reason = preview && ancestors.some((event) => successionAnchor(event.statement)?.target)
        ? "malformed" : validate(statement, decision);
      if (reason) rejected.set(id, reason);
      else {
        const event = { id, ...entry, statement };
        valid.push(event);
        closed.set(id, steps(identity, [...ancestors, event], preview, decision));
        for (const dep of statement.deps) heads.delete(dep);
        heads.add(id);
      }
    }
    for (const child of following.get(id) ?? []) {
      const count = remaining.get(child)! - 1;
      remaining.set(child, count);
      if (!count) ready.push(child);
    }
  }
  const { statuses, standing, entries } = decide(identity, valid, preview, closed.get(valid.at(-1)?.id ?? ""));
  const backup = [...entries.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const recognized = valid.filter((event) => understood(event.statement, preview));
  let rules = DEVICE_RULES;
  for (const { by, rules: required } of newer.values()) {
    const status = statuses.get(by)?.status;
    if (status === "active" || status === "suspended") rules = Math.max(rules, required!);
  }
  if (rules > DEVICE_RULES) throw new DeviceRulesTooNew(identity, rules);
  for (const id of remaining.keys()) {
    if (!rejected.has(id)) rejected.set(id, newer.has(id) ? "malformed" : "unknown_dependency");
  }

  const devices = new Map<IdentityRef, DeviceEntry>();
  for (const { statement: { kind, key, by, at } } of recognized) {
    if ((kind === "genesis" || kind === "add_key" || kind === "recover_key") && !devices.has(key)) {
      devices.set(key, { key, ...statuses.get(key)!,
        addedBy: kind === "genesis" ? null : by, addedAt: at, removedBy: null, removedAt: null });
    }
  }
  for (const event of standing) {
    const { kind, key, by, at } = event.statement;
    const device = devices.get(key);
    if (kind === "remove_key" && device?.status === "removed" && device.removedBy === null) {
      devices.set(key, { ...device, removedBy: by, removedAt: at });
    }
  }
  return {
    identity, rules, retired: [...standing].some(({ statement }) => statement.kind === "identity_retired"),
    devices: [...devices.values()], ...backup.length ? { backup } : {}, heads: [...heads].sort(),
    rejected: [...rejected.keys()].sort().map((id) => ({ id, reason: rejected.get(id)! })),
    degraded: recognized.filter((event) => !standing.has(event)).map(({ id }) => id).sort(),
  };
}
