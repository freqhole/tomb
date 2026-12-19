// requester-side operations: sending a knock and re-checking its status.

import type {
  KnockDeliveryAck,
  KnockRecord,
  KnockRequest,
  KnockStatusReply,
  KnockStore,
  KnockTransport,
  SendKnockResult,
} from "./types.js";

export interface CheckKnockStatusOptions {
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
): Promise<SendKnockResult> {
  const record = await store.createKnock({
    id: request.knockId,
    nodeId,
    direction: "outbound",
    scope: request.scope,
    message: request.message,
    metadata:
      request.requesterName !== undefined ? { requesterName: request.requesterName } : undefined,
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

  const retries = options.retries ?? 0;
  const backoffMs = options.backoffMs ?? 1000;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const reply = await transport.checkKnockStatus(record.nodeId, {
        knockId: record.id,
        scope: record.scope,
        message: record.message,
        ...(typeof record.metadata?.requesterName === "string"
          ? { requesterName: record.metadata.requesterName }
          : {}),
      });
      return await applyStatusReply(store, record, reply);
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(backoffMs * 2 ** attempt);
      }
    }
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
): Promise<KnockRecord> {
  if (reply.knockId !== record.id) {
    throw new Error(`status reply for knock ${reply.knockId} does not match ${record.id}`);
  }
  if (reply.status === "pending") return record;
  return store.recordDecision(
    record.id,
    {
      byNodeId: record.nodeId,
      outcome: reply.status,
      grantedRole: reply.grantedRole,
      at: Date.now(),
    },
  );
}
