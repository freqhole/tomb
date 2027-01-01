import { describe, expect, it } from "vitest";

import { decodeShareToken, encodeShareToken, extractShareToken, inviteForms, shareFragment } from "./codec.js";
import type { DocSharePayload, EntitySharePayload, InviteSharePayload, NodeSharePayload } from "./codec.js";

const NODE_ID = `ed25519-v1:${"ab".repeat(32)}`;
const OTHER_NODE_ID = `ed25519-v1:${"cd".repeat(32)}`;

describe("invite shares", () => {
  const invite: InviteSharePayload = {
    kind: "invite", nodeId: NODE_ID, resourceId: "app:wall", code: "secret_invite_code_123",
  };
  const optional = {
    relayHints: [NODE_ID, OTHER_NODE_ID],
    title: "the app",
    inviter: { name: "nancy", key: OTHER_NODE_ID },
  };

  it("round-trips every combination of optional fields", () => {
    for (let mask = 0; mask < 8; mask++) {
      const payload = {
        ...invite,
        ...(mask & 1 ? { relayHints: optional.relayHints } : {}),
        ...(mask & 2 ? { title: optional.title } : {}),
        ...(mask & 4 ? { inviter: optional.inviter } : {}),
      };
      expect(decodeShareToken(encodeShareToken(payload))).toEqual(payload);
    }
  });

  it("canonicalizes bare and prefixed keys on encode and decode", () => {
    const bare = "AB".repeat(32);
    const payload = { ...invite, nodeId: bare, relayHints: [` ed25519-v1:${bare} `], inviter: { name: "n", key: bare } };
    const canonical = { ...payload, nodeId: NODE_ID, relayHints: [NODE_ID], inviter: { name: "n", key: NODE_ID } };
    expect(decodeShareToken(encodeShareToken(payload))).toEqual(canonical);
    const wire = { v: 2, k: "invite", n: bare, r: invite.resourceId, c: invite.code, rh: [bare], f: payload.inviter };
    expect(decodeShareToken(btoa(JSON.stringify(wire)))).toEqual(canonical);
  });

  it("puts the token only in fragments, retaining the base path and query", () => {
    const forms = inviteForms(invite, { shareUrls: ["https://example.test/app?existing=1"], deepLinks: ["my-app"] });
    expect(forms.https).toBe(`https://example.test/app/?existing=1#share/${forms.plain}`);
    expect(forms.scheme).toBe(`my-app://open#share/${forms.plain}`);
    expect(forms.qr).toBe(forms.https);
    for (const form of [forms.https, forms.scheme, forms.plain, forms.qr]) {
      expect(form).toBeDefined();
      expect(decodeShareToken(form!)).toEqual(invite);
      if (form !== forms.plain) {
        const url = new URL(form!);
        for (const part of [url.host, url.pathname, url.search, url.username, url.password]) {
          expect(part).not.toContain(invite.code);
          expect(part).not.toContain(forms.plain);
        }
        expect(url.hash).toBe(`#share/${forms.plain}`);
      }
    }
  });

  it("skips unsafe bases and schemes and chooses the first valid form", () => {
    const hostile = ["http://example.test", "file:///tmp", "data:text/plain,x", "blob:https://example.test/id", "javascript:alert(1)", "not a url"];
    const schemes = ["http", "https", "file", "data", "blob", "javascript", "vbscript", "about", "UPPER", "bad:scheme", "1app", invite.code];
    const forms = inviteForms(invite, {
      shareUrls: [...hostile, `https://example.test/?secret=${invite.code}`, `https://example.test/%73ecret_invite_code_123`, "https://safe.test/path"],
      deepLinks: [...schemes, "safe.app+v1"],
    });
    expect(forms.https).toBe(`https://safe.test/path/#share/${forms.plain}`);
    expect(forms.scheme).toBe(`safe.app+v1://open#share/${forms.plain}`);
    const schemeOnly = inviteForms(invite, { shareUrls: hostile, deepLinks: schemes.concat("my-app") });
    expect(schemeOnly.https).toBeUndefined();
    expect(schemeOnly.qr).toBe(schemeOnly.scheme);
    const plainOnly = inviteForms(invite, { shareUrls: hostile, deepLinks: schemes });
    expect(plainOnly.https).toBeUndefined();
    expect(plainOnly.scheme).toBeUndefined();
    expect(plainOnly.qr).toBe(plainOnly.plain);
  });

  it("keeps a typical maximum-size invite below 1000 characters", () => {
    const payload = {
      ...invite, resourceId: "01234567-89ab-cdef-0123-456789abcdef", code: "x".repeat(128),
      relayHints: [NODE_ID, OTHER_NODE_ID, NODE_ID], title: "an app",
      inviter: { name: "n".repeat(64), key: OTHER_NODE_ID },
    };
    const token = encodeShareToken(payload);
    expect(token.length).toBeLessThan(1000);
    expect(decodeShareToken(token)).toEqual(payload);
  });

  it("rejects invalid invite fields and never falls back to a legacy doc", () => {
    const wire = { v: 2, k: "invite", n: NODE_ID, r: "app", c: invite.code };
    for (const invalid of [
      { ...wire, extra: true }, { ...wire, c: undefined }, { ...wire, k: "wrong" },
      { ...wire, c: "too-short" }, { ...wire, c: "a".repeat(129) }, { ...wire, c: "a".repeat(15) + "+" },
      { ...wire, r: "" }, { ...wire, r: "r".repeat(129) }, { ...wire, t: "t".repeat(65) },
      { ...wire, rh: [NODE_ID, NODE_ID, NODE_ID, NODE_ID] }, { ...wire, f: { name: "n".repeat(65), key: NODE_ID } },
      { ...wire, f: { name: "n", key: NODE_ID, extra: true } },
      { ...wire, n: `future-v1:${"ab".repeat(80)}` },
      { ...wire, n: `future-v1:${"ab".repeat(74)}`, r: "\u0000".repeat(128), t: "\u0000".repeat(64),
        rh: Array(3).fill(`future-v1:${"ab".repeat(74)}`),
        f: { name: "\u0000".repeat(64), key: `future-v1:${"ab".repeat(74)}` } },
      { ...wire, c: undefined, d: "legacy-doc" }, { ...wire, extra: true, d: "legacy-doc" },
    ]) expect(decodeShareToken(btoa(JSON.stringify(invalid)))).toBeNull();
  });

  it("preserves legacy payloads whose entity kind or extra key is invite", () => {
    expect(decodeShareToken(btoa(JSON.stringify({ v: 1, s: { n: NODE_ID }, k: "invite", i: "item" }))))
      .toMatchObject({ kind: "entity", entityKind: "invite", entityId: "item" });
    expect(decodeShareToken(btoa(JSON.stringify({ n: NODE_ID, d: "doc", k: "invite" }))))
      .toMatchObject({ kind: "doc", docId: "doc" });
  });
});

it("rejects unknown share payload kinds", () => {
  expect(() => encodeShareToken({ kind: "future" } as never)).toThrow(
    /^unreachable/,
  );
});

describe("encodeShareToken / decodeShareToken (current wire)", () => {
  it("normalizes node keys in current and legacy tokens", () => {
    const bare = "AB".repeat(32);
    for (const n of [bare, ` ${bare} `, `ed25519-v1:${bare}`, NODE_ID]) {
      const current = btoa(JSON.stringify({ v: 2, k: "node", n }));
      const legacy = btoa(JSON.stringify({ n, d: "doc" }));
      expect(decodeShareToken(current)).toMatchObject({ kind: "node", nodeId: NODE_ID });
      expect(decodeShareToken(legacy)).toMatchObject({ kind: "doc", nodeId: NODE_ID });
      expect(decodeShareToken(encodeShareToken({ kind: "node", nodeId: n })))
        .toMatchObject({ nodeId: NODE_ID });
    }
    expect(decodeShareToken(encodeShareToken({ kind: "node", nodeId: "future-v1:ABCD" })))
      .toMatchObject({ nodeId: "future-v1:abcd" });
  });

  it("rejects malformed bare and prefixed keys", () => {
    for (const n of ["ab".repeat(31), "z".repeat(64), "ed25519-v1:ab", "unknown:abcd"]) {
      expect(decodeShareToken(btoa(JSON.stringify({ v: 2, k: "node", n })))).toBeNull();
      expect(() => encodeShareToken({ kind: "node", nodeId: n })).toThrow();
    }
  });
  it("round-trips a node payload", () => {
    const payload: NodeSharePayload = { kind: "node", nodeId: NODE_ID, title: "my node" };
    const token = encodeShareToken(payload);
    expect(decodeShareToken(token)).toEqual(payload);
  });

  it("round-trips a doc payload with mode + title", () => {
    const payload: DocSharePayload = {
      kind: "doc",
      nodeId: NODE_ID,
      docId: "automerge:abc123",
      title: "shared playlist",
      mode: "knock",
    };
    const token = encodeShareToken(payload);
    expect(decodeShareToken(token)).toEqual(payload);
  });

  it("round-trips a doc payload with no optional fields", () => {
    const payload: DocSharePayload = { kind: "doc", nodeId: NODE_ID, docId: "automerge:xyz" };
    const token = encodeShareToken(payload);
    expect(decodeShareToken(token)).toEqual(payload);
  });

  it("round-trips an entity payload", () => {
    const payload: EntitySharePayload = {
      kind: "entity",
      source: { nodeId: NODE_ID, httpOrigin: "https://music.example.com" },
      entityKind: "album",
      entityId: "album-1",
      parentId: "artist-1",
      title: "a great album",
      artist: "someone",
      album: "a great album",
    };
    const token = encodeShareToken(payload);
    expect(decodeShareToken(token)).toEqual(payload);
  });

  it("round-trips unicode titles", () => {
    const payload: DocSharePayload = {
      kind: "doc",
      nodeId: NODE_ID,
      docId: "automerge:abc",
      title: "\u65e5\u672c\u8a9e \ud83c\udfb5",
    };
    const token = encodeShareToken(payload);
    expect(decodeShareToken(token)).toEqual(payload);
  });

  it("wraps the token in a #share/ fragment and decodes it back", () => {
    const payload: NodeSharePayload = { kind: "node", nodeId: NODE_ID };
    const fragment = shareFragment(payload);
    expect(fragment.startsWith("#share/")).toBe(true);
    expect(decodeShareToken(fragment)).toEqual(payload);
  });

  it("decodes a token embedded in a full url", () => {
    const payload: NodeSharePayload = { kind: "node", nodeId: NODE_ID };
    const token = encodeShareToken(payload);
    const url = `https://example.com/app/${shareFragment(payload)}`;
    expect(decodeShareToken(url)).toEqual(payload);
    expect(extractShareToken(url)).toBe(token);
  });

  it("truncates a trailing '&'-joined query only when a real #share/ prefix precedes it", () => {
    const payload: NodeSharePayload = { kind: "node", nodeId: NODE_ID };
    const token = encodeShareToken(payload);
    expect(extractShareToken(`#share/${token}&foo=bar`)).toBe(token);
    expect(extractShareToken(`share/${token}&foo=bar`)).toBe(token);
  });

  it("does NOT truncate at '&' when no #share/ or share/ prefix is present", () => {
    // a host app's own unrelated route can contain "&" without ever being
    // a share link at all (e.g. spume's `/radio?node_id=...&station_id=
    // ...`) - truncating here anyway used to make the output differ from
    // the input, which callers (see spume's extractShareTokenFromHash)
    // relied on as "a token was found", wrongly treating the truncated
    // leftovers as a real share token.
    const input = "/radio?node_id=deadbeef&station_id=abc123";
    expect(extractShareToken(input)).toBe(input);
  });
});

describe("decodeShareToken (legacy shapes)", () => {
  it("decodes the legacy versioned doc shape {v:1,n,d,t,m}", () => {
    const legacy = { v: 1, n: NODE_ID, d: "automerge:legacy", t: "old link", m: "public" };
    const token = btoa(JSON.stringify(legacy))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(decodeShareToken(token)).toEqual({
      kind: "doc",
      nodeId: NODE_ID,
      docId: "automerge:legacy",
      title: "old link",
      mode: "public",
    });
  });

  it("decodes the bare, unversioned doc shape {n,d}", () => {
    const legacy = { n: NODE_ID, d: "automerge:bare" };
    const token = btoa(JSON.stringify(legacy));
    expect(decodeShareToken(token)).toEqual({
      kind: "doc",
      nodeId: NODE_ID,
      docId: "automerge:bare",
    });
  });

  it("decodes the legacy entity permalink shape {v:1,s:{n,h},k,i,...}", () => {
    const legacy = {
      v: 1,
      s: { n: NODE_ID, h: "https://spume.example.com" },
      k: "song",
      i: "song-1",
      p: "album-1",
      t: "a song",
      a: "an artist",
      al: "an album",
    };
    const json = JSON.stringify(legacy);
    let bin = "";
    for (const byte of new TextEncoder().encode(json)) bin += String.fromCharCode(byte);
    const token = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(decodeShareToken(token)).toEqual({
      kind: "entity",
      source: { nodeId: NODE_ID, httpOrigin: "https://spume.example.com" },
      entityKind: "song",
      entityId: "song-1",
      parentId: "album-1",
      title: "a song",
      artist: "an artist",
      album: "an album",
    });
  });

  it("decodes a legacy token behind #share/ and share/ prefixes", () => {
    const legacy = { n: NODE_ID, d: OTHER_NODE_ID };
    const token = btoa(JSON.stringify(legacy));
    expect(decodeShareToken(`#share/${token}`)).toEqual({
      kind: "doc",
      nodeId: NODE_ID,
      docId: OTHER_NODE_ID,
    });
    expect(decodeShareToken(`share/${token}`)).toEqual({
      kind: "doc",
      nodeId: NODE_ID,
      docId: OTHER_NODE_ID,
    });
  });
});

describe("decodeShareToken (invalid input)", () => {
  it("returns null for empty input", () => {
    expect(decodeShareToken("")).toBeNull();
    expect(decodeShareToken("   ")).toBeNull();
  });

  it("returns null for non-base64 garbage", () => {
    expect(decodeShareToken("not a token!!! ###")).toBeNull();
  });

  it("returns null for valid base64 that isn't json", () => {
    expect(decodeShareToken(btoa("just a string"))).toBeNull();
  });

  it("returns null for json that matches no known shape", () => {
    const token = btoa(JSON.stringify({ foo: "bar" }));
    expect(decodeShareToken(token)).toBeNull();
  });

  it("returns null for a wire payload with an unsupported version", () => {
    const token = btoa(JSON.stringify({ v: 99, k: "node", n: NODE_ID }));
    expect(decodeShareToken(token)).toBeNull();
  });
});
