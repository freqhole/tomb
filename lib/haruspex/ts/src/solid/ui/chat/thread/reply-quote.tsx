import { Show } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import type { ChatReplyQuote } from "../types.js";

export interface ChatQuoteProps {
  quote: ChatReplyQuote;
  // makes a held quote a button that goes to the quoted message.
  onJump?(messageId: string): void;
}

// the quoted message above a reply, and in the composer while replying. a missing or deleted quote says so.
export function ChatQuote(props: ChatQuoteProps) {
  const t = useT();
  const held = () => (props.quote.state ?? "held") === "held";
  const body = () => (
    <>
      <Show when={props.quote.sender}>{sender => <span class="hx-chat-quote__sender">{sender()}</span>}</Show>
      <span class="hx-chat-quote__text">
        {held() ? props.quote.text : t(props.quote.state === "deleted" ? "chat-quote-deleted" : "chat-quote-missing")}
      </span>
    </>
  );
  return (
    <Show when={held() && props.onJump} fallback={<div class="hx-chat-quote" data-state={held() ? undefined : props.quote.state}>{body()}</div>}>
      {jump => (
        <button type="button" class="hx-chat-quote" title={t("chat-jump-to-quote", { name: props.quote.sender ?? "" })}
          onClick={() => jump()(props.quote.id)}>{body()}</button>
      )}
    </Show>
  );
}
