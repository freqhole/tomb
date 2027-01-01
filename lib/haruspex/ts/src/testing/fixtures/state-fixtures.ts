// fixture builders for state-module types: friend directory entries,
// pending/saved remotes, and endpoint adapters - deterministic test data
// for exercising peer-directory and remote-management logic.

import { vi } from "vitest";

import type { EndpointAdapter, EndpointState } from "../../state/endpoint-control.js";
export {
  makeFriendDirectoryEntry,
  makeFriendDirectoryEntries,
  makeSavedRemote,
  makePendingRemote,
  type SavedRemote,
  type PendingRemote,
} from "./state-data-fixtures.js";

/** creates a scriptable `EndpointAdapter` double - every method is a
 *  `vi.fn()`, and state-change listeners are managed in-memory so tests
 *  can drive state transitions by hand. */
export function createFakeEndpointAdapter(initial: EndpointState = "online"): EndpointAdapter {
  let state = initial;
  const handlers = new Set<(state: EndpointState) => void>();

  const adapter: EndpointAdapter = {
    stop: vi.fn(() => {
      state = "off";
      for (const h of handlers) h(state);
    }),
    restart: vi.fn(async () => {
      state = "online";
      for (const h of handlers) h(state);
    }),
    getEndpointState: () => state,
    onEndpointStateChange: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };

  return adapter;
}
