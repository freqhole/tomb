// zod schemas for the app server commands the app directory reads. these
// are app commands (`server_info`, `server_get_image_thumbnail`), not part of
// haruspex's rust api codegen.

import { z } from "zod";

export const serverInfoSchema = z.object({
  name: z.string().nullish(),
  description: z.string().nullish(),
  image_url: z.string().nullish(),
  image_blob_id: z.string().nullish(),
}).passthrough();
export const imageSchema = z.object({ data: z.string() });
