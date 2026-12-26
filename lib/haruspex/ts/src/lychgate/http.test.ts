import { describe, expect, it, vi } from "vitest";
import { createHttpLychgateClient, LychgateHttpError } from "./http.js";

const failure = (status: number, retryable: boolean) =>
  new Response(
    JSON.stringify({
      success: false,
      error: "request rejected",
      retryable,
    }),
    { status },
  );
describe("HTTP lychgate contract", () => {
  it("uses a canonical address and credentialed requests without redirects", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(failure(401, false));
    const client = createHttpLychgateClient("http://localhost:4177/", fetcher);
    expect(await client.transport.whoami()).toEqual({ authenticated: false });
    expect(fetcher).toHaveBeenCalledWith(
      "http://localhost:4177/api/whoami",
      expect.objectContaining({ credentials: "include", redirect: "error" }),
    );
  });
  it("does not disguise denied or malformed responses as an anonymous account", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(failure(403, false))
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { authenticated: true } })),
      );
    const client = createHttpLychgateClient("http://localhost:4177", fetcher);
    await expect(client.transport.whoami()).rejects.toBeInstanceOf(LychgateHttpError);
    await expect(client.transport.whoami()).rejects.toBeInstanceOf(SyntaxError);
    await expect(client.transport.whoami()).rejects.toThrow();
  });
  it.each([
    [409, false],
    [503, true],
  ])("preserves finish rejection/retry classification for HTTP %s", async (status, retryable) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(failure(status, retryable));
    const client = createHttpLychgateClient("http://localhost:4177", fetcher);
    expect(
      await client.transport.registerFinish({
        nonce: "original",
        origin: "http://localhost:4176",
        credential: {
          id: "aWQ",
          rawId: "aWQ",
          type: "public-key",
          response: { attestationObject: "Y2Jvcg", clientDataJSON: "e30" },
        },
      }),
    ).toEqual({ success: false, error: "request rejected", retryable });
  });
});
