// requester-side operations: sending a knock and re-checking its status.

import type {
  KnockDeliveryAck,
  KnockRecord,
  KnockRequest,
  KnockStatus,
  KnockStatusReply,
  KnockStore,
  KnockTransport,
  SendKnockResult,
} from "./types.js";
import { FREQHOLE_ROLE_HIERARCHY } from "../permissions/role-table.js";

/** project internal status to the requester-visible status. */
export function requesterStatus(status: KnockStatus): Exclude<KnockStatusReply["status"], "denied"> {
  switch (status) {
    case "pending": return "pending";
    case "accepted": return "accepted";
    case "denied": return "declined";
    default: throw new TypeError("invalid knock status");
  }
}

/** build a status reply without exposing local decisions, actor, or metadata. */
export function requesterStatusReply(record: KnockRecord) {
  if (record.direction !== "inbound") {
    throw new Error("cannot build a requester status reply for an outbound knock");
  }
  const app = record.metadata?.app;
  return {
    knockId: record.id,
    status: requesterStatus(record.status),
    ...(typeof app === "string" ? { app } : {}),
  };
}

export interface CheckKnockStatusOptions {
  /** clock for a decision recorded from a status reply. */
  now?: () => number;
  /** additional attempts after the first, each with exponential backoff.
   *  default 0 (a single attempt, no retry). */
  retries?: number;
  /** base backoff in ms; doubles each retry. default 1000. */
  backoffMs?: number;
  /** injectable delay, overridable in tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * send a fresh knock: creates the outbound record (enforcing the dedup
 * rule - throws KnockConflictError if one is already pending for this node
 * id + scope) and calls the transport once. the result keeps its delivery
 * acknowledgement separate from any later accepted/denied status. if the
 * transport call fails, the record remains pending for a later status check.
 */
export async function sendKnock(
  store: KnockStore,
  transport: KnockTransport,
  nodeId: string,
  request: KnockRequest,
  createdAt?: number,
): Promise<SendKnockResult> {
  const record = await store.createKnock({
    id: request.knockId,
    nodeId,
    direction: "outbound",
    scope: request.scope,
    message: request.message,
    ...(createdAt === undefined ? {} : { createdAt }),
    metadata: request.app === undefined && request.requesterName === undefined && request.metadata === undefined
      ? undefined : {
      ...request.metadata,
      ...(request.app === undefined ? {} : { app: request.app }),
      ...(request.requesterName === undefined ? {} : { requesterName: request.requesterName }),
    },
  });

  let deliveryAck: KnockDeliveryAck | null = null;
  try {
    const acknowledgement = await transport.sendKnock(nodeId, request);
    if (acknowledgement.knockId === request.knockId) {
      deliveryAck = acknowledgement;
    }
  } catch {
    // a missing or uncorrelated acknowledgement leaves the request pending for polling
  }
  return { record, deliveryAck };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * re-check status for a previously-sent knock. retries with exponential
 * backoff on transport failure (the peer may be transiently unreachable);
 * the last error is thrown once retries are exhausted.
 */
export async function checkKnockStatus(
  store: KnockStore,
  transport: KnockTransport,
  knockId: string,
  options: CheckKnockStatusOptions = {},
): Promise<KnockRecord> {
  const record = await store.getKnock(knockId);
  if (!record) {
    throw new Error(`knock ${knockId} not found`);
  }
  if (record.direction !== "outbound") {
    throw new Error("cannot check requester status for an inbound knock");
  }

  const retries = options.retries ?? 0;
  const backoffMs = options.backoffMs ?? 1000;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let reply: KnockStatusReply;
    try {
      reply = await transport.checkKnockStatus(record.nodeId, {
        knockId: record.id,
        scope: record.scope,
        ...(typeof record.metadata?.app === "string" ? { app: record.metadata.app } : {}),
        message: record.message,
        ...(typeof record.metadata?.requesterName === "string"
          ? { requesterName: record.metadata.requesterName }
          : {}),
      });
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(backoffMs * 2 ** attempt);
      }
      continue;
    }
    return applyStatusReply(store, record, reply, options.now ?? Date.now);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * persist a status reply against a record, appending a decision only when
 * the reply actually resolves the knock (accepted/denied) - a "still
 * pending" reply leaves the record and its audit log untouched.
 */
async function applyStatusReply(
  store: KnockStore,
  record: KnockRecord,
  reply: KnockStatusReply,
  now: () => number,
): Promise<KnockRecord> {
  if (reply.knockId !== record.id) {
    throw new Error(`status reply for knock ${reply.knockId} does not match ${record.id}`);
  }
  const app = typeof record.metadata?.app === "string" ? record.metadata.app : undefined;
  if (reply.app !== app) throw new Error("status reply app does not match the knock");
  if (reply.status === "pending") return record;
  if (reply.status !== "accepted" && reply.status !== "declined" && reply.status !== "denied") {
    throw new TypeError("invalid requester knock status");
  }
  if (reply.status === "accepted" && reply.grantedRole != null &&
      (typeof reply.grantedRole !== "string" ||
       !Object.hasOwn(FREQHOLE_ROLE_HIERARCHY, reply.grantedRole))) {
    throw new TypeError("invalid granted knock role");
  }
  return store.recordDecision(
    record.id,
    {
      byNodeId: record.nodeId,
      outcome: reply.status === "accepted" ? "accepted" : "denied",
      ...(reply.status === "accepted" && reply.grantedRole != null
        ? { grantedRole: reply.grantedRole }
        : {}),
      at: now(),
    },
  );
}
