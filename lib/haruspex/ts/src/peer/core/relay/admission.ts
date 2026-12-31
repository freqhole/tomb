// the applicant's side of sealed admission copies, the twin of rust `hand_to_relay_hub`: when an
// app knock cannot dial the authority, one sealed copy of the request goes to the relay hub the
// authority's friend profile evidence names. the copy is sealed once and kept, so a retry resends
// the same bytes and the hub answers duplicate; a new generation of the evidence seals a fresh copy.

import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { ADMISSION_SUITE, decodeOffer } from "../../../relay/admission/offer.js";
import { CarriedSchema } from "../../../relay/admission/schema.js";
import {
  ADMISSION_KIND, checkHeld, offerSelection, sealedDeadline, sealRequest, verifyBinding,
} from "../../../relay/admission/seal.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { KnockRecord } from "../../../knock/types.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import type { JsonValue } from "../../../social/policy/types.js";
import { readRequestProfile } from "../../../social/profile/contact-profile.js";
import { STORED_CARD, STORED_INTENT } from "../admission.js";
import type { CoreContext } from "../context.js";
import { appRequestProof } from "../invites.js";
import { HOSTED_APPS_NAMESPACE } from "../profile/rules.js";
import { readHostedApps } from "../profile/schema.js";
import { exchangeAdmission } from "./session.js";

/** where an applicant keeps the one sealed copy of a request it handed to a relay hub. */
const ADMISSION_COPY = "peer_core_admission_copy";
/**
 * a pending request's hand-off mark, by knock id: whether its relay hub took the copy. a request
 * whose mark says no is handed off again on the relay refresh tick.
 */
const ADMISSION_HANDED = "peer_core_admission_handed";

async function put(ctx: CoreContext, kind: string, id: string, value: JsonValue): Promise<void> {
  const tx = await ctx.store.begin();
  try {
    const key = RecordIdSchema.parse(id);
    const before = await tx.loadOpaque(kind, key, DEFAULT_RECORD_LIMITS);
    await tx.compareExchangeOpaque(kind, key, before?.revision ?? null, {
      recordKind: kind, id: key, revision: (before?.revision ?? -1) + 1, updatedAt: ctx.clock.now(),
      deletedAt: null, version: 1, value,
    }, DEFAULT_RECORD_LIMITS);
    await tx.commit();
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

/** hands one pending request to the authority's relay hub and keeps the outcome as its mark. */
export async function handOffRequest(
  ctx: CoreContext, authority: PeerKey, app: string, row: Pick<KnockRecord, "id" | "metadata" | "message">,
): Promise<boolean> {
  let handed = false;
  try {
    handed = await handToRelayHub(ctx, authority, app, row.id, row.metadata, row.message);
    return handed;
  } finally {
    await put(ctx, ADMISSION_HANDED, row.id, { handed });
  }
}

/**
 * the relay refresh tick's applicant side: each pending app request whose hand-off did not reach
 * the relay hub goes again. a request never handed off (it was delivered) has no mark.
 */
export async function retryHandOffs(ctx: CoreContext): Promise<void> {
  const store = ctx.options.knockStore;
  if (store === undefined) return;
  for (const row of await store.listPending()) {
    const app = row.metadata?.app;
    const authority = parsePeerKey(row.nodeId);
    if (row.direction !== "outbound" || typeof app !== "string" || !authority.ok) continue;
    const mark = await load(ctx, ADMISSION_HANDED, row.id);
    if (mark === null || typeof mark !== "object" || (mark as { handed?: unknown }).handed !== false) continue;
    try {
      await handOffRequest(ctx, authority.peer_key, app, row);
    } catch (error) {
      ctx.emergent("admission_hand_off_failed", error instanceof Error ? error.message : String(error), authority.peer_key);
    }
  }
}

async function load(ctx: CoreContext, kind: string, id: string) {
  const tx = await ctx.store.begin();
  try {
    const row = await tx.loadOpaque(kind, RecordIdSchema.parse(id), DEFAULT_RECORD_LIMITS);
    return row?.deletedAt === null ? row.value : undefined;
  } finally {
    await tx.rollback();
  }
}

/**
 * hands one pending request to the authority's relay hub as a sealed copy, when the authority's
 * evidence names one. false: the hub holds nothing for this request.
 */
export async function handToRelayHub(
  ctx: CoreContext, authority: PeerKey, app: string, id: string,
  metadata: Readonly<Record<string, unknown>> | undefined, message: string,
): Promise<boolean> {
  const ext = await load(ctx, "peer_core_friend_ext", authority);
  const hosted = ext !== null && typeof ext === "object" && !Array.isArray(ext)
    ? readHostedApps((ext as Record<string, unknown>)[HOSTED_APPS_NAMESPACE]) : [];
  const token = hosted.find((entry) => entry.id === app)?.admission;
  if (token == null) return false;
  const now = ctx.clock.now();
  const offer = await decodeOffer(token, { endpoint: authority, app }, now);
  if (!offer.ok) return false;
  const selection = offerSelection(offer.value);
  if (selection === undefined) return false;
  const binding = await verifyBinding(selection, offer.value, now);
  if (!binding.ok) return false;
  const kept = await load(ctx, ADMISSION_COPY, id);
  const payload = kept !== null && typeof kept === "object" && "payload" in kept && typeof kept.payload === "string"
    ? fromBase64url(kept.payload) : undefined;
  let sealed = payload !== undefined && checkHeld(binding.value, payload, now).ok ? payload : undefined;
  if (sealed === undefined) {
    const carried = CarriedSchema.safeParse(metadata?.[STORED_INTENT]);
    if (!carried.success || carried.data.intent.device !== ctx.options.signer.key || carried.data.intent.deadlineMs <= now) {
      return false;
    }
    const proof = await appRequestProof(ctx);
    if (proof === undefined) return false;
    const card = readRequestProfile(metadata?.[STORED_CARD]) ?? null;
    const made = await sealRequest(binding.value, carried.data.intent, { card, message }, proof,
      (bytes) => ctx.options.signer.sign(bytes), now);
    if (!made.ok || made.value === undefined) return false;
    sealed = made.value.sealed;
    await put(ctx, ADMISSION_COPY, id, { payload: base64url(sealed), app });
  }
  const deadline = sealedDeadline(sealed);
  const hub = parsePeerKey(offer.value.delegation.relay.key);
  if (deadline === undefined || deadline <= now || !hub.ok) return false;
  const reply = await exchangeAdmission(ctx, hub.peer_key, {
    type: "haruspex:relay-put", v: 2, kind: ADMISSION_KIND, target: authority, payload: base64url(sealed),
    suite: ADMISSION_SUITE, ttl_ms: deadline - now, app, admission: token,
  });
  return reply?.type === "haruspex:relay-ack" && (reply.result === "stored" || reply.result === "duplicate");
}
