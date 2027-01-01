import { createSignal, type Accessor } from "solid-js";
import type { ChatMessage, ChatReplyQuote } from "../types.js";

// what the composer is doing besides writing a new message.
export type ChatComposerContext = { kind: "reply"; quote: ChatReplyQuote } | { kind: "edit" };

export interface ChatComposeOptions {
  draft: Accessor<string>;
  setDraft(draft: string): void;
  // return false when the action was refused and the composer should keep its draft.
  onSend(text: string, replyTo?: string): boolean | void | Promise<boolean | void>;
  onEdit(message: ChatMessage, text: string): boolean | void | Promise<boolean | void>;
}

// headless reply and edit state for one composer. a send clears the draft; editing borrows the draft and gives the old one back after.
export function createChatCompose(options: ChatComposeOptions) {
  const [target, setTarget] = createSignal<{ kind: "reply" | "edit"; message: ChatMessage }>();
  let saved = "";
  const leaveEdit = () => {
    if (target()?.kind === "edit") options.setDraft(saved);
  };
  const context = (): ChatComposerContext | undefined => {
    const current = target();
    if (!current) return undefined;
    if (current.kind === "edit") return { kind: "edit" };
    const message = current.message;
    return { kind: "reply", quote: { id: message.id, sender: message.direction === "theirs" ? message.sender : undefined, text: message.text } };
  };
  return {
    target,
    context,
    reply(message: ChatMessage) {
      leaveEdit();
      setTarget({ kind: "reply", message });
    },
    edit(message: ChatMessage) {
      if (target()?.kind !== "edit") saved = options.draft();
      options.setDraft(message.text);
      setTarget({ kind: "edit", message });
    },
    cancel() {
      leaveEdit();
      setTarget(undefined);
    },
    submit(text: string) {
      const current = target();
      const draft = options.draft();
      const finish = (accepted: boolean | void) => {
        if (accepted === false || target() !== current) return;
        options.setDraft(current?.kind === "edit" ? saved : "");
        setTarget(undefined);
      };
      const result = current?.kind === "edit"
        ? text.trim() && text !== current.message.text ? options.onEdit(current.message, text) : undefined
        : options.onSend(text, current?.message.id);
      if (typeof result === "object") return result.then(accepted => {
        if (options.draft() === draft) finish(accepted);
      });
      finish(result);
    },
  };
}
