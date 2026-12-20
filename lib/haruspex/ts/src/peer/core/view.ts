import type { SocialSnapshot } from "../../social/contracts.js";
import type { ScenarioView } from "../../testing/peer/types.js";

const byName = (left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name);

/** projects a store snapshot for assertions: live records only, peers by name where known. */
export function buildView(snapshot: SocialSnapshot, nameOf: (key: never) => string): ScenarioView {
  const name = (key: string | null) => key === null ? "unknown" : nameOf(key as never);
  const friends = snapshot.edges
    .filter((edge) => edge.deleted_at == null)
    .map((edge) => ({ name: name(edge.peer_key), peer: name(edge.peer_key), status: edge.status }))
    .sort(byName)
    .map(({ peer, status }) => ({ peer, status }));
  const incoming = snapshot.pendingRequests
    .filter((request) => request.deleted_at == null)
    .map((request) => ({
      name: name(request.from.key),
      from: name(request.from.key),
      status: String(request.status),
      expiresAt: request.expires_at ?? null,
    }))
    .sort(byName)
    .map(({ from, status, expiresAt }) => ({ from, status, expiresAt }));
  const outgoing = snapshot.outboundRequests
    .filter((request) => request.deleted_at == null)
    .map((request) => ({
      name: name(request.to.key),
      to: name(request.to.key),
      status: String(request.status),
      expiresAt: request.expires_at ?? null,
    }))
    .sort(byName)
    .map(({ to, status, expiresAt }) => ({ to, status, expiresAt }));
  return { friends, requests: { incoming, outgoing } };
}
