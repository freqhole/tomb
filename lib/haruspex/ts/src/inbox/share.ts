import { canonicalText, parsePeerKey, type PeerKey } from "../identity/index.js";
import type { StrongAssertion } from "../knock/index.js";
import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import { inboxDeterministicId } from "./model.js";
import { inboxItemBodySpec, inboxItemToWire } from "./record.js";
import { canonicalJson } from "../record/canonical.js";
import type {
  InboxStoreError,
  InboxItemDelivery,
  Result,
  ShareRecipient,
  InboxSummary,
  OpenLink,
  InboxOffer,
} from "./model.js";

export interface SharePolicy {
  maxRecipients: number;
  defaultExpiryDays: number;
}

export type SharePolicyValidationError =
  | "max_recipients_above_ceiling"
  | "default_expiry_days_above_ceiling";

export function defaultSharePolicy(): SharePolicy {
  return { maxRecipients: 50, defaultExpiryDays: 30 };
}

export function createSharePolicy(
  maxRecipients: number,
  defaultExpiryDays: number,
): Result<SharePolicy, SharePolicyValidationError> {
  if (!Number.isSafeInteger(maxRecipients) || maxRecipients < 0 || maxRecipients > 50) {
    return { ok: false, error: "max_recipients_above_ceiling" };
  }
  if (!Number.isSafeInteger(defaultExpiryDays) || defaultExpiryDays < 0 || defaultExpiryDays > 30) {
    return { ok: false, error: "default_expiry_days_above_ceiling" };
  }
  return { ok: true, value: { maxRecipients, defaultExpiryDays } };
}

export interface ShareApp {
  readonly appId: string;
  resolveRecipients(selected: ShareRecipient[]): Promise<Result<PeerKey[], ShareError>>;
  prepareOffer(
    offer: InboxOffer,
    recipients: PeerKey[],
    now: UnixMillis,
    assertion?: StrongAssertion,
  ): Promise<Result<PreparedOffer, ShareError>>;
}

export interface PreparedOffer {
  readonly offer: InboxOffer;
  readonly receipt: unknown;
}

export type DeliveryStatus = "delivered" | "deferred";
export interface InboxDeliveryPort {
  deliver(item: InboxItemDelivery, recipient: PeerKey): Promise<Result<DeliveryStatus, InboxDeliveryError>>;
}

export type InboxDeliveryError =
  | { kind: "invalid-item" }
  | { kind: "too-large" }
  | { kind: "unsupported-feature" }
  | { kind: "transport-unavailable" }
  | { kind: "serialization" }
  | { kind: "expired" }
  | { kind: "not-friend" }
  | { kind: "receive-failed" };

export type ShareError =
  | { kind: "invalid-recipient" }
  | { kind: "invalid-offer" }
  | { kind: "not-friend" }
  | { kind: "group-unavailable" }
  | { kind: "too-many-recipients" }
  | { kind: "offer-creation-failed" }
  | { kind: "role-exceeds-sender" }
  | { kind: "strong-assertion-required" }
  | { kind: "expired" }
  | { kind: "store"; error: InboxStoreError };

export interface SendShareInput {
  recipients: ShareRecipient[];
  summary: InboxSummary;
  open: OpenLink[];
  offer?: InboxOffer;
  expiresAt?: UnixMillis;
}

export interface DeliveryReport {
  delivered: PeerKey[];
  deferred: PeerKey[];
  failed: { peer: PeerKey; error: InboxDeliveryError }[];
}

export interface SendShareOutput {
  itemId: RecordId;
  recipientCount: number;
  expiresAt: UnixMillis;
  delivery: DeliveryReport;
}

function validRecordId(value: unknown): value is RecordId {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    canonicalJson(value);
    return true;
  } catch {
    return false;
  }
}

function validPeerKey(value: unknown): value is PeerKey {
  return typeof value === "string" && parsePeerKey(value).ok;
}

function validSharePolicy(policy: unknown): policy is SharePolicy {
  if (typeof policy !== "object" || policy === null) return false;
  const candidate = policy as Partial<SharePolicy>;
  return typeof candidate.maxRecipients === "number"
    && typeof candidate.defaultExpiryDays === "number"
    && Number.isSafeInteger(candidate.maxRecipients)
    && Number.isSafeInteger(candidate.defaultExpiryDays)
    && candidate.maxRecipients >= 0
    && candidate.maxRecipients <= 50
    && candidate.defaultExpiryDays >= 0
    && candidate.defaultExpiryDays <= 30;
}

function validOffer(offer: InboxOffer): boolean {
  if (!offer || typeof offer !== "object") return false;
  if (offer.kind === "group") return typeof offer.group === "string" && offer.group.length > 0;
  return offer.kind === "resource" && typeof offer.resource === "string" && offer.resource.length > 0 &&
    ["viewer", "member", "admin"].includes(offer.role);
}

function offerWithinRequest(requested: InboxOffer, prepared: InboxOffer): boolean {
  if (requested.kind === "group" && prepared.kind === "group") return requested.group === prepared.group;
  if (requested.kind === "resource" && prepared.kind === "resource") {
    const rank = { blocked: -1, viewer: 0, member: 1, admin: 2, root: 3 };
    return requested.resource === prepared.resource && rank[prepared.role] >= 0 &&
      rank[prepared.role] <= rank[requested.role];
  }
  return false;
}

export async function sendShare(
  input: SendShareInput,
  sender: string,
  sourceItemId: RecordId,
  sharePolicy: SharePolicy,
  now: UnixMillis,
  assertion: StrongAssertion | undefined,
  app: ShareApp,
  delivery: InboxDeliveryPort,
  { requireDelivery = false } = {},
): Promise<Result<SendShareOutput, ShareError>> {
  if (typeof input !== "object" || input === null
    || !Array.isArray(input.recipients)
    || typeof input.summary !== "object"
    || input.summary === null
    || typeof input.summary.title !== "string"
    || !Array.isArray(input.open)) {
    return { ok: false, error: { kind: "invalid-recipient" } };
  }
  if (!validRecordId(sourceItemId) || typeof app.appId !== "string" || !app.appId) {
    return { ok: false, error: { kind: "invalid-recipient" } };
  }
  const parsedSender = parsePeerKey(sender);
  if (!parsedSender.ok) {
    return { ok: false, error: { kind: "invalid-recipient" } };
  }
  const canonicalSender = parsedSender.peer_key;
  if (!validSharePolicy(sharePolicy)) {
    return { ok: false, error: { kind: "too-many-recipients" } };
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    return { ok: false, error: { kind: "expired" } };
  }
  if (input.expiresAt !== undefined
    && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt < 0)) {
    return { ok: false, error: { kind: "expired" } };
  }
  if (input.offer !== undefined) {
    if (!validOffer(input.offer)) return { ok: false, error: { kind: "invalid-offer" } };
    if (input.offer.kind === "resource" && input.offer.role === "admin" && assertion === undefined) {
      return { ok: false, error: { kind: "strong-assertion-required" } };
    }
  }
  const expiresAt = input.expiresAt === undefined
    ? (now + sharePolicy.defaultExpiryDays * 24 * 60 * 60 * 1000) as UnixMillis
    : Math.min(input.expiresAt, now + sharePolicy.defaultExpiryDays * 24 * 60 * 60 * 1000) as UnixMillis;
  if (!Number.isSafeInteger(expiresAt) || expiresAt < now) {
    return { ok: false, error: { kind: "expired" } };
  }
  const body = {
    kind: "share", app: app.appId, from: canonicalSender, to: [], summary: input.summary,
    offer: input.offer, open: input.open, actions: [], state: "new" as const, expiresAt,
  };
  try {
    inboxItemBodySpec.validate(body);
  } catch {
    return { ok: false, error: { kind: "invalid-offer" } };
  }
  const resolved = await app.resolveRecipients(input.recipients);
  if (!resolved.ok) return resolved;
  const recipientSet = new Set<string>();
  for (const recipient of resolved.value) {
    if (!validPeerKey(recipient)) {
      return { ok: false, error: { kind: "invalid-recipient" } };
    }
    const canonical = canonicalText(recipient);
    if (!canonical.ok) {
      return { ok: false, error: { kind: "invalid-recipient" } };
    }
    recipientSet.add(canonical.text);
  }
  const recipients = Array.from(recipientSet, text => text as PeerKey);
  if (recipients.length > sharePolicy.maxRecipients || recipients.length > 50) {
    return { ok: false, error: { kind: "too-many-recipients" } };
  }
  let preparedOffer: InboxOffer | undefined;
  if (input.offer) {
    const prepared = await app.prepareOffer(input.offer, recipients, now, assertion);
    if (!prepared.ok) return prepared;
    preparedOffer = prepared.value.offer;
    if (!validOffer(preparedOffer) || !offerWithinRequest(input.offer, preparedOffer)) {
      return { ok: false, error: { kind: "invalid-offer" } };
    }
    try {
      inboxItemBodySpec.validate({ ...body, offer: preparedOffer });
    } catch {
      return { ok: false, error: { kind: "invalid-offer" } };
    }
  }
  const kind = preparedOffer?.kind === "group" ? "group-invite" : "share";
  const id = inboxDeterministicId(canonicalSender, kind, sourceItemId);
  if (!id.ok) return { ok: false, error: { kind: "invalid-recipient" } };
  const report: DeliveryReport = { delivered: [], deferred: [], failed: [] };
  for (const recipient of recipients) {
    const message: InboxItemDelivery = {
      sourceItemId,
      kind,
      app: app.appId,
      from: canonicalSender,
      to: [recipient],
      summary: structuredClone(input.summary),
      offer: preparedOffer === undefined ? undefined : structuredClone(preparedOffer),
      open: structuredClone(input.open),
      actions: input.offer ? ["accept", "decline", "dismiss", "open"] : ["dismiss", "open"],
      expiresAt,
      ext: {},
      extra: {},
    };
    const sent = await delivery.deliver(message, recipient);
    if (!sent.ok) report.failed.push({ peer: recipient, error: sent.error });
    else if (sent.value === "delivered") report.delivered.push(recipient);
    else report.deferred.push(recipient);
    if (requireDelivery && (!sent.ok || sent.value !== "delivered")) break;
  }
  return {
    ok: true,
    value: { itemId: id.value, recipientCount: recipients.length, expiresAt, delivery: report },
  };
}

export async function sendGroupInvite(
  input: SendShareInput,
  sender: string,
  sourceItemId: RecordId,
  sharePolicy: SharePolicy,
  now: UnixMillis,
  assertion: StrongAssertion | undefined,
  app: ShareApp,
  delivery: InboxDeliveryPort,
): Promise<Result<SendShareOutput, ShareError>> {
  if (!input.offer || input.offer.kind !== "group") {
    return { ok: false, error: { kind: "invalid-offer" } };
  }
  return sendShare(input, sender, sourceItemId, sharePolicy, now, assertion, app, delivery);
}

export async function deliverToResourceAdmins(
  resource: string,
  item: InboxItemDelivery,
  admins: PeerKey[],
  port: InboxDeliveryPort,
): Promise<Result<DeliveryReport, InboxDeliveryError>> {
  if (typeof resource !== "string" || resource.length === 0
    || !validRecordId(item.sourceItemId)
    || typeof item.kind !== "string"
    || item.kind.length === 0
    || typeof item.app !== "string"
    || item.app.length === 0
    || !validPeerKey(item.from)
    || !Number.isSafeInteger(item.expiresAt)
    || item.expiresAt < 0
    || typeof item.summary !== "object"
    || item.summary === null
    || typeof item.summary.title !== "string") {
    return { ok: false, error: { kind: "invalid-item" } };
  }
  try {
    const { sourceItemId, ...body } = item;
    inboxItemToWire({
      ...body, id: sourceItemId, rev: 1, updated_at: 0 as UnixMillis,
      deleted_at: null, v: 1, state: "new",
    });
  } catch {
    return { ok: false, error: { kind: "invalid-item" } };
  }
  const seen = new Set<string>();
  const recipients: PeerKey[] = [];
  for (const admin of admins) {
    if (!validPeerKey(admin)) {
      return { ok: false, error: { kind: "invalid-item" } };
    }
    const canonical = canonicalText(admin);
    if (!canonical.ok || seen.has(canonical.text)) continue;
    seen.add(canonical.text);
    const recipient = canonical.text as PeerKey;
    if (!recipient) continue;
    recipients.push(recipient);
  }
  const report: DeliveryReport = { delivered: [], deferred: [], failed: [] };
  for (const recipient of recipients) {
    const recipientItem = { ...structuredClone(item), to: [recipient] };
    const sent = await port.deliver(recipientItem, recipient);
    if (!sent.ok) report.failed.push({ peer: recipient, error: sent.error });
    else if (sent.value === "delivered") report.delivered.push(recipient);
    else report.deferred.push(recipient);
  }
  return { ok: true, value: report };
}
