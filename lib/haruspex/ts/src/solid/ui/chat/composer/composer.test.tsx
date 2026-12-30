// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { ChatComposer, type ChatComposerProps, type ChatComposerState } from "./composer.jsx";
import { createChatCompose } from "./compose-state.js";
import type { ChatMessage } from "../types.js";

function mount(view: Parameters<typeof render>[0]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(view, host);
  return { host, dispose: () => { dispose(); host.remove(); } };
}

const enter = (target: Element, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

describe("chat composer keyboard", () => {
  it("sends on enter, keeps shift-enter and ime composition as text, and honors sendOnEnter", () => {
    const [sendOnEnter, setSendOnEnter] = createSignal(true);
    const onSend = vi.fn();
    const { host, dispose } = mount(() => (
      <ChatComposer draft="hi" state="ready" onDraftChange={vi.fn()} onSend={onSend} sendOnEnter={sendOnEnter()} />
    ));
    try {
      const textarea = host.querySelector("textarea")!;
      expect(enter(textarea, { shiftKey: true }).defaultPrevented).toBe(false);
      expect(enter(textarea, { isComposing: true }).defaultPrevented).toBe(false);
      textarea.dispatchEvent(new CompositionEvent("compositionstart"));
      enter(textarea);
      textarea.dispatchEvent(new CompositionEvent("compositionend"));
      expect(onSend).not.toHaveBeenCalled();

      expect(enter(textarea).defaultPrevented).toBe(true);
      expect(onSend).toHaveBeenCalledExactlyOnceWith("hi");

      setSendOnEnter(false);
      expect(enter(textarea).defaultPrevented).toBe(false);
      expect(onSend).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it("blocks blank, sending and disabled drafts on enter", () => {
    const [draft, setDraft] = createSignal("  \n");
    const [state, setState] = createSignal<ChatComposerState>("ready");
    const [disabled, setDisabled] = createSignal(false);
    const onSend = vi.fn();
    const { host, dispose } = mount(() => (
      <ChatComposer draft={draft()} state={state()} disabled={disabled()} onDraftChange={setDraft} onSend={onSend} />
    ));
    try {
      const textarea = host.querySelector("textarea")!;
      enter(textarea);
      setDraft("ok");
      setState("sending");
      enter(textarea);
      setState("offline");
      setDisabled(true);
      expect(textarea.disabled).toBe(true);
      expect(host.querySelector<HTMLButtonElement>(".hx-chat-composer__send")!.disabled).toBe(true);
      enter(textarea);
      expect(onSend).not.toHaveBeenCalled();
      setDisabled(false);
      enter(textarea);
      expect(onSend).toHaveBeenCalledExactlyOnceWith("ok");
    } finally {
      dispose();
    }
  });

  it("keeps the draft and rejects submit while sealing is unavailable", () => {
    const [sealStatus, setSealStatus] = createSignal<ChatComposerProps["sealStatus"]>("unavailable");
    const onSend = vi.fn();
    const { host, dispose } = mount(() => (
      <ChatComposer draft="held draft" state="ready" sealStatus={sealStatus()} onDraftChange={vi.fn()} onSend={onSend} />
    ));
    try {
      const textarea = host.querySelector("textarea")!;
      const send = host.querySelector<HTMLButtonElement>('[type="submit"]')!;
      expect(textarea.disabled).toBe(true);
      expect(send.disabled).toBe(true);
      enter(textarea);
      send.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(onSend).not.toHaveBeenCalled();

      setSealStatus("waiting");
      expect(textarea.disabled).toBe(false);
      expect(send.disabled).toBe(false);
      expect(textarea.value).toBe("held draft");
      host.querySelector<HTMLButtonElement>(".hx-chat-composer__seal")!.click();
      expect(onSend).not.toHaveBeenCalled();
      enter(textarea);
      expect(onSend).toHaveBeenCalledExactlyOnceWith("held draft");
    } finally {
      dispose();
    }
  });
});

describe("chat composer slots", () => {
  it("shows the panel above the bar, lists attachments with removal and sends attachments without text", () => {
    const onSend = vi.fn();
    const onRemove = vi.fn();
    const { host, dispose } = mount(() => (
      <ChatComposer
        draft=""
        state="ready"
        onDraftChange={vi.fn()}
        onSend={onSend}
        panel={<p data-panel>search</p>}
        attachments={[{ id: "a1", label: "blue tape" }]}
        onRemoveAttachment={onRemove}
      />
    ));
    try {
      const form = host.querySelector("form")!;
      expect(form.firstElementChild?.querySelector("[data-panel]")).not.toBeNull();
      const remove = host.querySelector<HTMLButtonElement>(".hx-chat-composer__attachment-remove")!;
      expect(remove.getAttribute("aria-label")).toBe("remove \u2068blue tape\u2069");
      remove.click();
      expect(onRemove).toHaveBeenCalledWith("a1");
      const send = host.querySelector<HTMLButtonElement>(".hx-chat-composer__send")!;
      expect(send.disabled).toBe(false);
      send.click();
      expect(onSend).toHaveBeenCalledWith("");
    } finally {
      dispose();
    }
  });

  it("grows the text field with the draft", () => {
    const [draft, setDraft] = createSignal("");
    const { host, dispose } = mount(() => <ChatComposer draft={draft()} state="ready" onDraftChange={setDraft} />);
    try {
      const textarea = host.querySelector("textarea")!;
      expect(textarea.style.height).toBe("");
      Object.defineProperty(textarea, "scrollHeight", { configurable: true, get: () => 88 });
      setDraft("one\ntwo\nthree");
      expect(parseFloat(textarea.style.height)).toBe(88);
    } finally {
      dispose();
    }
  });
});

describe("chat composer reply and edit", () => {
  const message = (id: string, text: string): ChatMessage => ({ id, direction: "own", text, timeLabel: "6:00 pm" });

  it("quotes the reply target, edits with the draft borrowed and given back, and cancels with escape", () => {
    const [draft, setDraft] = createSignal("half typed");
    const onSend = vi.fn();
    const onEdit = vi.fn();
    let compose!: ReturnType<typeof createChatCompose>;
    const { host, dispose } = mount(() => {
      compose = createChatCompose({ draft, setDraft, onSend, onEdit });
      return (
        <ChatComposer draft={draft()} state="ready" onDraftChange={setDraft} context={compose.context()}
          onCancelContext={compose.cancel} onSend={compose.submit} />
      );
    });
    try {
      const textarea = host.querySelector("textarea")!;
      const sendLabel = () => host.querySelector(".hx-chat-composer__send")!.textContent;
      compose.reply({ ...message("a", "the original"), direction: "theirs", sender: "sluggo" });
      expect(host.querySelector(".hx-chat-composer__context .hx-chat-quote__text")?.textContent).toBe("the original");
      expect(document.activeElement).toBe(textarea);
      enter(textarea);
      expect(onSend).toHaveBeenCalledWith("half typed", "a");
      expect(host.querySelector(".hx-chat-composer__context")).toBeNull();
      expect(textarea.value).toBe("");
      setDraft("half typed");

      compose.edit(message("b", "before"));
      expect(textarea.value).toBe("before");
      expect(sendLabel()).toContain("save");
      setDraft("before");
      enter(textarea);
      expect(onEdit).not.toHaveBeenCalled();
      expect(textarea.value).toBe("half typed");

      compose.edit(message("b", "before"));
      setDraft("after");
      enter(textarea);
      expect(onEdit).toHaveBeenCalledWith(message("b", "before"), "after");

      compose.edit(message("b", "before"));
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(host.querySelector(".hx-chat-composer__context")).toBeNull();
      expect(textarea.value).toBe("half typed");
    } finally {
      dispose();
    }
  });

  it("keeps a rejected edit and restores the old draft only after a successful retry", async () => {
    const [draft, setDraft] = createSignal("unsent message");
    const onEdit = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const compose = createChatCompose({ draft, setDraft, onSend: vi.fn(), onEdit });
    compose.edit(message("b", "original"));
    setDraft("replacement");

    await compose.submit(draft());
    expect(compose.context()).toEqual({ kind: "edit" });
    expect(draft()).toBe("replacement");

    await compose.submit(draft());
    expect(onEdit).toHaveBeenLastCalledWith(message("b", "original"), "replacement");
    expect(compose.context()).toBeUndefined();
    expect(draft()).toBe("unsent message");
  });
});
