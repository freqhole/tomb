import { z } from "zod";
import { AuthenticationChallengeSchema, RegistrationChallengeSchema } from "../webauthn/types.js";
import type { WebauthnTransport } from "../webauthn/transport.js";
import {
  GroupMemberSchema,
  GroupSchema,
  GroupSummarySchema,
  HubAccountSchema,
  parseHubTarget,
  type HubClient,
} from "./client.js";

export class HubHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "HubHttpError";
  }
}
const failureSchema = z.object({
  success: z.literal(false),
  error: z.string(),
  retryable: z.boolean(),
});

/** binds the reference hub HTTP contract; other adapters implement HubClient. */
export function createHttpHubClient(baseUrl: string, fetcher: typeof fetch = fetch): HubClient {
  const target = parseHubTarget(baseUrl);
  if (target.type !== "http") throw new Error("the HTTP client needs an HTTP hub address");
  const base = target.url;
  async function request<T>(path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await fetcher(`${base}/api/${path}`, {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      redirect: "error",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: unknown = await response.json();
    if (!response.ok) {
      const failure = failureSchema.parse(json);
      throw new HubHttpError(failure.error, response.status, failure.retryable);
    }
    const envelope = z.object({ success: z.literal(true), data: z.unknown() }).parse(json);
    return schema.parse(envelope.data);
  }
  const transport: WebauthnTransport = {
    async registerStart(req) {
      return {
        success: true,
        data: await request(
          "register/start",
          z.object({ nonce: z.string(), challenge: RegistrationChallengeSchema }),
          req,
        ),
      };
    },
    async registerFinish(req) {
      try {
        return { success: true, data: await request("register/finish", HubAccountSchema, req) };
      } catch (error) {
        if (!(error instanceof HubHttpError)) throw error;
        return { success: false, error: error.message, retryable: error.retryable };
      }
    },
    async loginStart(req) {
      return {
        success: true,
        data: await request(
          "login/start",
          z.object({ nonce: z.string(), challenge: AuthenticationChallengeSchema }),
          req,
        ),
      };
    },
    async loginFinish(req) {
      return { success: true, data: await request("login/finish", HubAccountSchema, req) };
    },
    async whoami() {
      try {
        return await request("whoami", HubAccountSchema);
      } catch (error) {
        if (error instanceof HubHttpError && error.status === 401) return { authenticated: false };
        throw error;
      }
    },
  };
  return {
    transport,
    groups: () => request("groups", z.array(GroupSummarySchema)),
    members: (group) =>
      request(`groups/${encodeURIComponent(group)}/members`, z.array(GroupMemberSchema)),
    createGroup: (name) => request("groups", GroupSchema, { name }),
    async changeMember(group, identity_id, action) {
      await request(`groups/${encodeURIComponent(group)}/members`, z.null(), {
        identity_id,
        action,
      });
    },
    async logout() {
      await request("logout", z.null(), {});
    },
  };
}
