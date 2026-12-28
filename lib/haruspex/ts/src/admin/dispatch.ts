// the admin command surface haruspex's own rust api serves, as a transport-
// agnostic ts binding: an app hands over anything that can dispatch a named
// command (http, p2p, tauri) and gets typed knock, user, peer and invite
// operations back.

import { z } from "zod";

/** anything that can run an admin command and return its data, throwing on a
 *  failed response. an app's own admin client satisfies this structurally. */
export interface AdminDispatch {
  dispatchOrThrow(command: string, args?: unknown): Promise<unknown>;
}

export const adminRequestSchema = z.strictObject({
  id: z.string(), name: z.string(), message: z.string(),
  status: z.enum(["pending", "accepted", "rejected"]), createdAt: z.int(),
});

/** one structured error from a failed admin command. */
export const adminErrorDetailSchema = z.object({
  error_type: z.string().optional(),
  title: z.string().optional(),
  detail: z.string(),
});
export type AdminErrorDetail = z.infer<typeof adminErrorDetailSchema>;

/** the `errors` of a failed command response carried by a thrown error
 *  (`error.response.errors`), or none. */
export function adminErrorDetails(error: unknown): AdminErrorDetail[] {
  const response = (error as { response?: { errors?: unknown } } | null)?.response;
  const parsed = z.array(adminErrorDetailSchema).safeParse(response?.errors);
  return parsed.success ? parsed.data : [];
}

/** a thrown error's readable message. */
export function adminErrorMessage(error: unknown): string {
  const detail = adminErrorDetails(error)[0]?.detail;
  if (detail) return detail;
  return error instanceof Error ? error.message : String(error);
}
