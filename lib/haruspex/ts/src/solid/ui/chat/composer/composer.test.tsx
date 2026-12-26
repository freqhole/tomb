// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { ChatComposer, type ChatComposerProps, type ChatComposerState } from "./composer.jsx";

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
