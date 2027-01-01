import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SHARE_WEB_HOST,
  buildShareUrls,
  classifyShareDeepLink,
  decodeShareToken,
  encodeShareToken,
  extractShareTokenFromDeepLink,
  extractShareTokenFromHash,
  extractShareTokenFromSearch,
  getShareWebHost,
  isFreqholeDeepLink,
  routeShareDeepLink,
  type SharePayloadV1,
} from "./permalink";

vi.mock("../app/services/charnel/mode", () => ({
  isCharnelMode: vi.fn(() => false),
}));

import { isCharnelMode } from "../app/services/charnel/mode";

function stubOrigin(origin: string) {
  vi.stubGlobal("window", { location: { origin } });
}

describe("getShareWebHost", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(isCharnelMode).mockReturnValue(false);
  });

  it("uses the page origin when it's a real http(s) host", () => {
    stubOrigin("https://music.example.com");
    expect(getShareWebHost()).toBe("https://music.example.com");
  });

  it("falls back to DEFAULT_SHARE_WEB_HOST when visiting the canonical spume host directly - it has no preview subdomain of its own, unlike a self-hosted instance", () => {
    stubOrigin("https://spume.freqhole.net");
    expect(getShareWebHost()).toBe(DEFAULT_SHARE_WEB_HOST);
  });

  it("falls back for tauri's custom-scheme origin (macos/ios/linux)", () => {
    stubOrigin("tauri://localhost");
    expect(getShareWebHost()).toBe(DEFAULT_SHARE_WEB_HOST);
  });

  it("falls back for tauri's https-scheme android origin", () => {
    // android's tauri webview reports an http(s)-scheme origin, unlike
    // every other platform - a scheme-only check would let this through.
    stubOrigin("https://tauri.localhost");
    expect(getShareWebHost()).toBe(DEFAULT_SHARE_WEB_HOST);
  });

  it("falls back whenever isCharnelMode() reports tauri, regardless of origin shape", () => {
    vi.mocked(isCharnelMode).mockReturnValue(true);
    stubOrigin("https://music.example.com");
    expect(getShareWebHost()).toBe(DEFAULT_SHARE_WEB_HOST);
  });

  it("falls back for a non-http(s) origin", () => {
    stubOrigin("file://");
    expect(getShareWebHost()).toBe(DEFAULT_SHARE_WEB_HOST);
  });
});

describe("extractShareTokenFromHash", () => {
  const payload: SharePayloadV1 = {
    v: 1,
    s: { n: "a".repeat(64) },
    k: "radio_station",
    i: "station-1",
  };

  it("extracts a token from spume's own #?share=<token> shape", () => {
    const token = encodeShareToken(payload);
    expect(extractShareTokenFromHash(`#?${"share"}=${token}`)).toBe(token);
  });

  it("extracts a token from spume's #/route?share=<token> shape", () => {
    const token = encodeShareToken(payload);
    expect(extractShareTokenFromHash(`#/albums/xyz?share=${token}`)).toBe(token);
  });

  it("does NOT treat an unrelated route containing '&' as a share token", () => {
    // reproduces a real bug: `startSharedRadioStation` navigates to
    // `/radio?node_id=...&station_id=...` after a share link's "play
    // radio station" button - this must never be misread as a second,
    // bogus share token by the same hashchange listener that noticed the
    // ORIGINAL link, or the share modal reopens with garbage and shows
    // "invalid share token" right after a successful share resolve.
    expect(
      extractShareTokenFromHash(`/radio?node_id=${"a".repeat(64)}&station_id=abc123`)
    ).toBeNull();
  });

  it("still extracts a haruspex-style #share/<token> fragment", () => {
    const token = encodeShareToken(payload);
    expect(extractShareTokenFromHash(`#share/${token}`)).toBe(token);
  });

  it("returns null for an unrelated hash with no share marker at all", () => {
    expect(extractShareTokenFromHash("#/settings")).toBeNull();
    expect(extractShareTokenFromHash("")).toBeNull();
  });
});

describe("buildShareUrls", () => {
  const payload: SharePayloadV1 = {
    v: 1,
    s: { n: "a".repeat(64) },
    k: "radio_station",
    i: "station-1",
  };

  it("accepts bare and prefixed keys and returns the canonical form", () => {
    const nodeId = "ab".repeat(32);
    for (const n of [nodeId, ` ${nodeId.toUpperCase()} `, `ed25519-v1:${nodeId}`]) {
      expect(decodeShareToken(encodeShareToken({ ...payload, s: { n } })).s.n)
        .toBe(`ed25519-v1:${nodeId}`);
    }
  });

  it("puts the token in a real query param, not the hash", () => {
    const token = encodeShareToken(payload);
    const { webUrl, appUrl } = buildShareUrls(payload, "https://example.com");
    expect(webUrl).toBe(`https://example.com/?share=${token}#`);
    expect(appUrl).toBe(`freqhole://o/${token}`);
  });

  it("round-trips through extractShareTokenFromSearch", () => {
    const token = encodeShareToken(payload);
    const { webUrl } = buildShareUrls(payload, "https://example.com");
    const url = new URL(webUrl);
    expect(extractShareTokenFromSearch(url.search)).toBe(token);
  });
});

describe("extractShareTokenFromDeepLink", () => {
  it("accepts exact supported app deep-link shapes", () => {
    expect(extractShareTokenFromDeepLink("freqhole://o/abc-123")).toBe("abc-123");
    expect(extractShareTokenFromDeepLink("FREQHOLE://SHARE/abc_123")).toBe("abc_123");
  });

  it("preserves prior query and fragment suffix compatibility", () => {
    expect(extractShareTokenFromDeepLink("freqhole://o/abc-123?source=legacy")).toBe("abc-123");
    expect(extractShareTokenFromDeepLink("freqhole://share/abc_123#legacy")).toBe("abc_123");
  });

  it("rejects unknown hosts and extra path segments", () => {
    expect(extractShareTokenFromDeepLink("other://o/abc-123")).toBeNull();
    expect(extractShareTokenFromDeepLink("freqhole://evil/abc-123")).toBeNull();
    expect(extractShareTokenFromDeepLink("freqhole://o/abc-123/extra")).toBeNull();
    expect(extractShareTokenFromDeepLink("freqhole://o/abc.123")).toBe("abc.123");
  });

  it("recognizes the app scheme for explicit malformed-link handling", () => {
    expect(isFreqholeDeepLink("freqhole://evil/abc")).toBe(true);
    expect(isFreqholeDeepLink("https://example.com/share/abc")).toBe(false);
  });

  it("does not turn malformed payload content into a valid share", () => {
    expect(() => decodeShareToken("not-a-share-token")).toThrow();
  });

  it("classifies runtime and cold-start routes consistently", () => {
    expect(classifyShareDeepLink("freqhole://o/abc-123")).toEqual({
      kind: "share",
      token: "abc-123",
    });
    expect(classifyShareDeepLink("freqhole://evil/abc-123")).toEqual({
      kind: "malformed",
    });
    expect(classifyShareDeepLink("https://example.com/share/abc-123")).toEqual({
      kind: "ignored",
    });
  });

  it("routes runtime malformed links to the resolver and never to shared-item persistence", () => {
    const onShare = vi.fn();
    const onMalformed = vi.fn();
    const onIgnored = vi.fn();
    routeShareDeepLink("freqhole://evil/not-a-token", {
      onShare,
      onMalformed,
      onIgnored,
    });
    expect(onMalformed).toHaveBeenCalledWith("freqhole://evil/not-a-token");
    expect(onShare).not.toHaveBeenCalled();
    expect(onIgnored).not.toHaveBeenCalled();
  });

  it("routes cold-start valid links once and ignores unrelated app launches", () => {
    const onShare = vi.fn();
    const onMalformed = vi.fn();
    const onIgnored = vi.fn();
    routeShareDeepLink("freqhole://o/abc-123?source=cold-start", {
      onShare,
      onMalformed,
      onIgnored,
    });
    expect(onShare).toHaveBeenCalledWith("abc-123");
    expect(onMalformed).not.toHaveBeenCalled();
    expect(onIgnored).not.toHaveBeenCalled();

    routeShareDeepLink("https://example.com", { onShare, onMalformed, onIgnored });
    expect(onIgnored).toHaveBeenCalledWith("https://example.com");
  });
});

describe("extractShareTokenFromSearch", () => {
  const payload: SharePayloadV1 = {
    v: 1,
    s: { n: "a".repeat(64) },
    k: "radio_station",
    i: "station-1",
  };

  it("extracts a token from a bare query string", () => {
    const token = encodeShareToken(payload);
    expect(extractShareTokenFromSearch(`?share=${token}`)).toBe(token);
    expect(extractShareTokenFromSearch(`share=${token}`)).toBe(token);
  });

  it("returns null for an empty or share-less query string", () => {
    expect(extractShareTokenFromSearch("")).toBeNull();
    expect(extractShareTokenFromSearch("?foo=bar")).toBeNull();
  });
});
