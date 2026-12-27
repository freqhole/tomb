// detects "add remote" share links pasted or scanned anywhere in the app -
// the `?r=<node_id>` query-param scheme (see docs/SEND_TO_REMOTE_PLAN.md)
// used by QR codes, TopNav's own share menu (TopNav.tsx), and
// RemotesSettingsView's share action.

import { parsePeerKey } from "@freqhole/haruspex/identity";

/**
 * extracts a node_id/peer_addr suitable for AddRemoteModal's address
 * field from a `?r=<node_id>` url (full url, or a bare query fragment) or
 * a bare or prefixed peer key. returns null when `text` doesn't look like an
 * add-remote link at all.
 */
export function extractAddRemoteValue(text: string): string | null {
  const trimmed = text.trim();

  try {
    const url = new URL(trimmed);
    const rParam = url.searchParams.get("r");
    if (rParam) {
      const key = parsePeerKey(rParam);
      return key.ok ? key.peer_key : rParam;
    }
  } catch {
    // not a full url
  }

  const query = trimmed.indexOf("?");
  if (query >= 0) {
    const rParam = new URLSearchParams(trimmed.slice(query + 1)).get("r");
    if (rParam) {
      const key = parsePeerKey(rParam);
      return key.ok ? key.peer_key : rParam;
    }
  }

  const key = parsePeerKey(trimmed);
  return key.ok ? key.peer_key : null;
}
