// zod schemas for the admin command surface. the command bodies are
// rust-owned (`api/codegen/schema.ts`); this file only layers each call
// site's current behavior on top of them.

import { z } from "zod";
import {
  AdminGeneratedInviteSchema,
  AdminInvitesGenerateResponseSchema,
  AdminPeersAllowResponseSchema,
  ErrorDetailSchema,
} from "../api/index.js";

export const adminRequestSchema = z.strictObject({
  id: z.string(), name: z.string(), message: z.string(),
  status: z.enum(["pending", "accepted", "rejected"]), createdAt: z.int(),
});

/** one structured error from a failed admin command; only `detail` is
 *  required, matching what failed responses have always been read with. */
export const adminErrorDetailSchema = ErrorDetailSchema.partial({ error_type: true, title: true });

/** `invites_generate`, reading only each code. */
export const adminGeneratedCodesSchema = AdminInvitesGenerateResponseSchema.extend({
  codes: z.array(AdminGeneratedInviteSchema.pick({ code: true })),
});

/** `peers_allow`, without the echoed node id. */
export const adminPeerAllowedSchema = AdminPeersAllowResponseSchema.pick({
  user_id: true,
  username: true,
  created_user: true,
});
