// permalink (deep-link) encoder / decoder for share urls.
//
// url shape (see docs/SEND_TO_REMOTE_PLAN.md):
//   freqhole://o/<base64url(payload)>
//   https://<webHost>/?share=<base64url(payload)>#
//
// the web form's token lives in a real top-level query parameter, not the
// url hash - a url's fragment is never sent to the server at all (basic
// http/browser behavior), so nothing server-side (including a cloudflare
// pages function) can ever read it to render a nicer link preview for
// crawlers. the trailing bare `#` is just spume's own HashRouter getting
// its usual (here, trivially empty) hash to parse - same as a plain visit
// to the site root, no new route-handling needed.
//
// this used to put the token inside the hash instead (`#?share=...`), to
// dodge two static-hosting-specific hazards a real path segment would hit
// (404 on a host with no spa-fallback rewrite, and colliding with the
// `/:remoteId` dynamic route - a bare `#share/<token>` fragment, the
// shape other freqhole apps use, matches that route and triggers a real
// "remote not found" navigation before this file's own hashchange
// listener gets a chance to look at it). a real query param dodges both
// of those the same way the hash did (it's not a path segment, and it
// sits before any route-matching happens) while actually reaching the
// server - so there was no real tradeoff once link-preview rendering
// came up as a reason to want that. `extractShareTokenFromHash` still
// decodes the old `#?share=...` shape forever, for any link already
// shared before this change.
//
// the token itself is just spume's own field names (`v`/`s`/`k`/`i`/...)
// over haruspex's shared `@freqhole/haruspex/share` codec (its legacy v1
// "entity" wire shape) rather than a second, hand-rolled codec — so a
// share link decodes the same way here as it does in skein or any other
// haruspex-based app, even though spume still embeds the token in its own
// router-safe url shape. `decodeShareToken` rejects (throws) any token
// that decodes to a non-`entity` haruspex payload (a bare node reference,
// or another app's own doc/canvas share) — those aren't resolvable here.
//
// at least one of `s.n` (source iroh node id, 64 hex) or `s.h` (source http
// origin) must be present so a recipient can resolve the entity.

import type { ShareTargetKind } from "../components/share/types";
import { isCharnelMode } from "../app/services/charnel/mode";
import { parsePeerKey } from "@freqhole/haruspex/identity";
import {
  decodeShareToken as haruspexDecodeShareToken,
  encodeShareToken as haruspexEncodeShareToken,
  extractShareToken as haruspexExtractShareToken,
  type EntitySharePayload,
} from "@freqhole/haruspex/share";

const VALID_KINDS: ShareTargetKind[] = [
  "album",
  "playlist",
  "song",
  "artist",
  "radio_station",
  "video",
  "video_series",
];

/** v1 share payload. keep field names short — they end up in url bars. */
export interface SharePayloadV1 {
  /** schema version. always 1. */
  v: 1;
  /** source identity. at least one of `n` / `h` must be set. */
  s: {
    /** source iroh node id (64 hex). preferred for p2p clients. */
    n?: string;
    /** source http origin, e.g. "https://music.example.com". */
    h?: string;
  };
  /** entity kind. */
  k: ShareTargetKind;
  /** entity id on the source remote. */
  i: string;
  /**
   * optional parent entity id — used today only for `k: "song"` to carry
   * the album id so the resolver can navigate to the album view and
   * highlight the song row. ignored for other kinds.
   */
  p?: string;
  /** optional human display title — for nicer toasts; not trusted. */
  t?: string;
  /** optional artist name — not trusted, display only. */
  a?: string;
  /** optional album name — not trusted, display only. for song shares. */
  al?: string;
  /**
   * display name of the remote the sharer resolved this content from -
   * the sharer's own locally-cached label for it, not a canonical name
   * (remote names are per-user address-book entries). shown in link
   * previews + the "shared with you" view so a recipient has context for
   * where something came from.
   */
  rn?: string;
  /**
   * video `content_type` ("series" | "movie" | "clip" | "karaoke" |
   * "music_video" - see grimoire's `Video::content_type`). only set for
   * `k: "video"`.
   */
  ct?: string;
  /**
   * title of the series a shared video belongs to, when it's attached to
   * one. only set for `k: "video"` - a `k: "video_series"` share already
   * carries the series' own title via `t`.
   */
  st?: string;
}

export interface ShareUrls {
  /** `https://<webHost>/#?share=<token>` web mirror. */
  webUrl: string;
  /** `freqhole://o/<token>` app deep link. */
  appUrl: string;
}

/** query param name used inside the hash for web share urls. */
export const SHARE_HASH_PARAM = "share";

/**
 * default web mirror host for share urls - a dedicated link-preview +
 * redirect subdomain (see client/share-preview/functions/index.ts), not
 * spume.freqhole.net itself. spume.freqhole.net is a large SPA with lots
 * of static sub-resources, which makes a cloudflare pages function there
 * awkward: `functions/` only auto-deploys when it sits at the project's
 * configured root directory (pinned to the repo root for spume's own
 * npm-workspace-style build command), and the alternative ("advanced
 * mode" `_worker.js`) routes every request - including every JS/CSS/image
 * sub-resource - through a function, with no clear way to exclude static
 * assets from that. a dedicated subdomain with no static asset tree of
 * consequence sidesteps the whole problem. overridable via
 * `buildShareUrls(p, host)`.
 */
export const DEFAULT_SHARE_WEB_HOST = "https://share.freqhole.net";

/** the canonical freqhole-hosted spume origin - NOT a self-hosted
 *  deployment's own domain. used by `getShareWebHost()` below to tell
 *  "this is literally spume.freqhole.net itself" apart from "this is some
 *  self-hoster's own domain" - only the former should redirect share urls
 *  to `DEFAULT_SHARE_WEB_HOST` instead of its own origin, since a
 *  self-hosted instance has no `share.*` preview subdomain of its own. */
const CANONICAL_SPUME_ORIGIN = "https://spume.freqhole.net";

/**
 * returns the best available web host for share urls.
 * uses the current page origin when it's http(s) AND isn't the canonical
 * freqhole-hosted spume origin (i.e. a self-hosted instance, served from
 * its own domain - there's no `share.*` preview subdomain for those, so
 * their own origin is the best available host). falls back to
 * `DEFAULT_SHARE_WEB_HOST` (the dedicated preview subdomain) when running
 * inside tauri (origin is `tauri://localhost` or similar), when visiting
 * spume.freqhole.net itself directly in a browser, or in any other
 * non-http(s) context.
 *
 * tauri's internal webview origin isn't always non-http(s): macOS/iOS/Linux
 * use the custom `tauri://localhost` scheme (caught by the scheme check
 * below), but android's webview reports an *http(s)-scheme* origin —
 * `https://tauri.localhost` — which the old scheme-only check let straight
 * through as if it were a real, shareable host. filter both forms out
 * explicitly (by hostname, not just scheme), plus fall back whenever
 * `isCharnelMode()` says we're in tauri at all, regardless of what the
 * origin string happens to look like on a given platform.
 */
export function getShareWebHost(): string {
  try {
    const origin = window.location.origin;
    if (isCharnelMode()) return DEFAULT_SHARE_WEB_HOST;
    if (origin === CANONICAL_SPUME_ORIGIN) return DEFAULT_SHARE_WEB_HOST;

    let hostname = "";
    try {
      hostname = new URL(origin).hostname.toLowerCase();
    } catch {
      hostname = "";
    }
    const isTauriOrigin =
      origin.startsWith("tauri://") ||
      hostname === "tauri.localhost" ||
      hostname.endsWith(".tauri.localhost");

    if (!isTauriOrigin && (origin.startsWith("https://") || origin.startsWith("http://"))) {
      return origin;
    }
  } catch {
    // window not available (ssr / test context)
  }
  return DEFAULT_SHARE_WEB_HOST;
}

// ---- encoder / decoder -----------------------------------------------------

/** spume's own `SharePayloadV1` <-> haruspex's shared `EntitySharePayload`
 * wire shape - same information, different field names/nesting. keeping
 * this adapter (rather than renaming every field through spume) lets
 * every existing call site stay untouched while the actual encode/decode
 * work runs through the one shared codec every freqhole app (skein
 * included) uses, instead of a second, hand-rolled implementation. */
function toEntityPayload(p: SharePayloadV1): EntitySharePayload {
  return {
    kind: "entity",
    source: { nodeId: p.s.n, httpOrigin: p.s.h },
    entityKind: p.k,
    entityId: p.i,
    parentId: p.p,
    title: p.t,
    artist: p.a,
    album: p.al,
    remoteName: p.rn,
    contentType: p.ct,
    seriesTitle: p.st,
  };
}

function fromEntityPayload(e: EntitySharePayload): SharePayloadV1 {
  return {
    v: 1,
    s: { n: e.source.nodeId, h: e.source.httpOrigin },
    k: e.entityKind as ShareTargetKind,
    i: e.entityId,
    p: e.parentId,
    t: e.title,
    a: e.artist,
    al: e.album,
    rn: e.remoteName,
    ct: e.contentType,
    st: e.seriesTitle,
  };
}

/**
 * validate + encode a share payload. throws on invalid input so callers
 * fail loudly at construction time rather than producing a junk url.
 */
export function encodeShareToken(p: SharePayloadV1): string {
  validatePayload(p);
  return haruspexEncodeShareToken(toEntityPayload(p));
}

/**
 * decode a share token back to a `SharePayloadV1`. accepts a bare token, a
 * `#share/<token>`/`share/<token>` fragment, or a full url ending in one
 * (see haruspex's `extractShareToken`) - the caller doesn't need to strip
 * anything itself. throws on invalid base64/json, on a token that decodes
 * to a non-`entity` share (e.g. a bare node reference or another app's doc
 * share - not resolvable here), or on any structural/semantic check that
 * fails.
 */
export function decodeShareToken(token: string): SharePayloadV1 {
  const payload = haruspexDecodeShareToken(token);
  if (!payload) {
    throw new Error("invalid share token");
  }
  if (payload.kind !== "entity") {
    throw new Error(`unsupported share token kind: "${payload.kind}"`);
  }
  const out = fromEntityPayload(payload);
  validatePayload(out);
  return out;
}

/**
 * build share urls from a payload. the token lives in a real top-level
 * query parameter (`?share=...`), not the hash fragment - the fragment
 * portion of a url is never sent to the server at all (basic http/browser
 * behavior), so a server-side function can't ever read it to render a
 * nicer link preview. putting it here instead lets `share.freqhole.net`
 * (see client/share-preview/functions/index.ts) see it and render a
 * per-item preview for crawlers (slack/discord/imessage/etc.) - that's a
 * dedicated subdomain, not spume.freqhole.net itself (see
 * `DEFAULT_SHARE_WEB_HOST`'s own doc comment for why).
 *
 * `#` is appended with nothing after it so spume's own HashRouter still
 * sees a (trivially empty, same as a bare visit to the site root) hash to
 * parse - matches this app's existing behavior for a plain root visit,
 * no new route-handling needed. the previous `#?share=...` shape is still
 * decoded by `extractShareTokenFromHash` for any link already shared
 * before this change - those just never get a dynamic preview, since the
 * fragment they're stuck with genuinely can't reach a server after the
 * fact.
 */
export function buildShareUrls(p: SharePayloadV1, webHost: string = getShareWebHost()): ShareUrls {
  const token = encodeShareToken(p);
  const host = webHost.replace(/\/+$/, "");
  return {
    webUrl: `${host}/?${SHARE_HASH_PARAM}=${token}#`,
    appUrl: `freqhole://o/${token}`,
  };
}

/**
 * extract a share token from an app deep link.
 * accepts `freqhole://o/<token>` and `freqhole://share/<token>`, with
 * optional query or fragment suffixes. unknown hosts and extra path
 * segments are rejected.
 */
export function extractShareTokenFromDeepLink(url: string): string | null {
  if (typeof url !== "string") return null;
  // preserve the previous parser's compatibility with query or fragment
  // suffixes. only a slash after the token starts a new path segment and is
  // rejected; suffix data cannot change the token itself.
  const match = url.trim().match(/^freqhole:\/\/(?:o|share)\/([^/?#]+)(?:[?#].*)?$/i);
  return match?.[1] ?? null;
}

/** true when a string attempted to use the freqhole app custom scheme. */
export function isFreqholeDeepLink(url: string): boolean {
  return typeof url === "string" && /^freqhole:\/\//i.test(url.trim());
}

export type DeepLinkRoute =
  | { kind: "share"; token: string }
  | { kind: "malformed" }
  | { kind: "ignored" };

/**
 * classify a deep link once so cold-start and runtime event paths cannot
 * disagree. malformed app-scheme links stay explicit, while unrelated urls
 * are ignored and never persisted or opened.
 */
export function classifyShareDeepLink(url: string): DeepLinkRoute {
  const token = extractShareTokenFromDeepLink(url);
  if (token) return { kind: "share", token };
  if (isFreqholeDeepLink(url)) return { kind: "malformed" };
  return { kind: "ignored" };
}

export interface ShareDeepLinkHandlers {
  onShare: (token: string) => void;
  onMalformed: (url: string) => void;
  onIgnored?: (url: string) => void;
}

/** shared by runtime and cold-start app deep-link handoff. */
export function routeShareDeepLink(url: string, handlers: ShareDeepLinkHandlers): DeepLinkRoute {
  const route = classifyShareDeepLink(url);
  if (route.kind === "share") handlers.onShare(route.token);
  else if (route.kind === "malformed") handlers.onMalformed(url);
  else handlers.onIgnored?.(url);
  return route;
}

/**
 * extract a share token from a real query string (e.g.
 * `window.location.search`) - the current shape `buildShareUrls` emits
 * (see its doc comment for why the token moved here from the hash).
 */
export function extractShareTokenFromSearch(search: string): string | null {
  if (!search) return null;
  const stripped = search.startsWith("?") ? search.slice(1) : search;
  return new URLSearchParams(stripped).get(SHARE_HASH_PARAM);
}

/**
 * extract a share token from a hash string (e.g. `window.location.hash`).
 * accepts spume's own legacy `#?share=...` / `#/whatever?share=...`
 * shapes (links shared before `buildShareUrls` moved the token to a real
 * query param - see that function's doc comment - still need to keep
 * decoding here forever, since a link already out in the wild can't be
 * un-shared), and falls back to haruspex's `#share/<token>`/`share/<token>`
 * fragment shape for a link generated by one of those other apps.
 */
export function extractShareTokenFromHash(hash: string): string | null {
  if (!hash) return null;
  const stripped = hash.startsWith("#") ? hash.slice(1) : hash;
  const qIdx = stripped.indexOf("?");
  if (qIdx >= 0) {
    const token = new URLSearchParams(stripped.slice(qIdx + 1)).get(SHARE_HASH_PARAM);
    if (token) return token;
  }
  // only defer to haruspex's own `#share/`/`share/` fragment shape when
  // that prefix is actually present. previously this ran unconditionally
  // and inferred "a token was found" from `fallback !== stripped` alone -
  // haruspex's own extractShareToken used to ALSO truncate at the first
  // "&" even with no share prefix present at all, so a route like this
  // app's own `/radio?node_id=...&station_id=...` (the only spume route
  // whose hash contains an unrelated "&") came out "changed" purely from
  // that truncation and was wrongly treated as a real share token -
  // reopening the share modal with garbage right after a station-share
  // link's own "play radio station" button navigated there. haruspex's
  // truncation is now itself gated on the prefix matching (see its own
  // fix), but checking here too means this call site can never regress
  // the same way even if that invariant ever changes upstream.
  if (!stripped.includes("#share/") && !stripped.startsWith("share/")) return null;
  const fallback = haruspexExtractShareToken(stripped);
  return fallback && fallback !== stripped ? fallback : null;
}

/**
 * scan arbitrary text for a valid share token. ignores any surrounding
 * text — domain, protocol, query params, line noise — and returns the
 * first base64url-shaped substring that decodes as a SharePayloadV1.
 * returns null when no decodable token is found.
 */
export function extractShareTokenFromAnyText(input: string): string | null {
  if (!input) return null;
  const matches = input.match(/[A-Za-z0-9_-]{40,}/g);
  if (!matches) return null;
  for (const candidate of matches) {
    try {
      decodeShareToken(candidate);
      return candidate;
    } catch {
      // not a share token; keep scanning
    }
  }
  return null;
}

// ---- validation ------------------------------------------------------------

function validatePayload(p: SharePayloadV1): void {
  if (p.v !== 1) {
    throw new Error(`invalid share payload: v must be 1, got ${String(p.v)}`);
  }
  if (!VALID_KINDS.includes(p.k)) {
    throw new Error(`invalid share payload: unknown kind "${String(p.k)}"`);
  }
  if (!p.i || typeof p.i !== "string") {
    throw new Error("invalid share payload: missing entity id (i)");
  }
  if (!p.s || (p.s.n === undefined && p.s.h === undefined)) {
    throw new Error(
      "invalid share payload: at least one of s.n (node_id) or s.h (http origin) must be set"
    );
  }
  if (p.s.n !== undefined && !parsePeerKey(p.s.n).ok) {
    throw new Error(`invalid share payload: s.n is not a peer key, got "${p.s.n}"`);
  }
  if (p.s.h !== undefined) {
    try {
      const url = new URL(p.s.h);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error(`bad protocol: ${url.protocol}`);
      }
      // origin only — paths/queries leak through otherwise.
      if (p.s.h !== url.origin) {
        throw new Error(`s.h must be a bare origin, got "${p.s.h}"`);
      }
    } catch (e) {
      throw new Error(`invalid share payload: s.h: ${String(e)}`);
    }
  }
}
