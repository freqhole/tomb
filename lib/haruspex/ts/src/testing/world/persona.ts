import { z } from "zod";

import { scenarioDurationSchema } from "../peer/scenario-duration.js";
import { personaCommandNames } from "./world.generated.js";

const commandNameSchema = z.enum(personaCommandNames);

const friendRequestSchema = z.discriminatedUnion("answer", [
  z.strictObject({ answer: z.literal("accept") }),
  z.strictObject({ answer: z.literal("decline") }),
  z.strictObject({ answer: z.literal("never") }),
  z.strictObject({
    answer: z.literal("delayed"),
    decision: z.enum(["accept", "decline"]),
    after: scenarioDurationSchema,
  }),
]);

const chatTriggerSchema = z.union([
  z.strictObject({ phrase: z.string().min(1), match: z.enum(["exact", "word"]), reply: z.string().min(1) }),
  z.strictObject({ phrase: z.string().min(1), match: z.enum(["exact", "word"]), reaction: z.string().min(1) }),
]);

const chatSchema = z.strictObject({
  behavior: z.enum(["reply", "noReply", "emoji", "cycle"]),
  replies: z.array(z.string().min(1)).min(1).optional(),
  reactions: z.array(z.string().min(1)).min(1).optional(),
  commands: z.strictObject({
    scope: z.enum(["anyone", "owner"]),
    enabled: z.array(commandNameSchema).min(1),
  }).optional(),
  triggers: z.array(chatTriggerSchema).optional(),
}).superRefine((chat, context) => {
  const hasReplies = chat.replies !== undefined;
  const hasReactions = chat.reactions !== undefined;
  const validContents = chat.behavior === "reply" ? hasReplies && !hasReactions
    : chat.behavior === "noReply" ? !hasReplies && !hasReactions
      : chat.behavior === "emoji" ? !hasReplies && hasReactions
        : hasReplies || hasReactions;
  if (!validContents) {
    context.addIssue({ code: "custom", message: `invalid content for chat behavior ${chat.behavior}` });
  }
  if (chat.commands && new Set(chat.commands.enabled).size !== chat.commands.enabled.length) {
    context.addIssue({ code: "custom", path: ["commands", "enabled"], message: "duplicate chat command" });
  }
  const phrases = chat.triggers?.map(({ phrase }) => phrase) ?? [];
  if (new Set(phrases).size !== phrases.length) {
    context.addIssue({ code: "custom", path: ["triggers"], message: "duplicate chat trigger phrase" });
  }
});

export const personaSchema = z.strictObject({
  friendRequest: friendRequestSchema.optional(),
  chat: chatSchema.optional(),
  presence: z.strictObject({
    behavior: z.literal("flap"),
    onlineFor: scenarioDurationSchema,
    offlineFor: scenarioDurationSchema,
  }).optional(),
  appUse: z.array(z.strictObject({
    app: z.string().min(1),
    action: z.string().min(1),
    every: scenarioDurationSchema,
  })).optional(),
});

export const personasSchema = z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), personaSchema);

export type Persona = z.output<typeof personaSchema>;
