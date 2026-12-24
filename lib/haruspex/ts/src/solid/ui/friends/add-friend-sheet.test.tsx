// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddFriendViewModel, PersonView } from "../../../panel/view-models/add-friend.js";
import { AddFriendSheet } from "./add-friend-sheet.jsx";
import { UiI18nProvider } from "../i18n/context.jsx";
import { defaultUiTranslator } from "../../../i18n/index.js";

const person: PersonView = {
  id: "nancy",
  name: "nancy",
  initials: "N",
  tone: "pink",
  description: "you",
};

const model: AddFriendViewModel = {
  state: "composing",
  tab: "link",
  person,
  introduction: "",
  peerId: "",
  status: "composing",
  detail: "review what nancy shared before sending.",
};

describe("add friend sheet", () => {
  it("keeps default landmark labels and allows per-instance overrides", () => {
    const host = document.createElement("div");
    const dispose = render(() => (
      <>
        <AddFriendSheet model={model} />
        <AddFriendSheet model={model} ariaLabel="add a friend for nancy" navigationAriaLabel="ways to add a friend for nancy" />
      </>
    ), host);

    const sheets = host.querySelectorAll(".hx-sheet");
    expect(sheets[0]?.getAttribute("aria-label")).toBe("add a friend");
    expect(sheets[0]?.querySelector("nav")?.getAttribute("aria-label")).toBe("ways to add a friend");
    expect(sheets[1]?.getAttribute("aria-label")).toBe("add a friend for nancy");
    expect(sheets[1]?.querySelector("nav")?.getAttribute("aria-label")).toBe("ways to add a friend for nancy");
    dispose();
  });

  describe("request feedback", () => {
    let host: HTMLDivElement;
    beforeEach(() => {
      host = document.body.appendChild(document.createElement("div"));
    });
    afterEach(() => host.remove());

    it.each(["accepted", "declined", "expired", "queued offline"] as const)(
      "shows a compact summary for %s",
      state => {
        const onNextAction = vi.fn();
        const onSend = vi.fn();
        const time = { label: "today at 10:15 am", dateTime: "2026-12-20T10:15:00Z" };
        const dispose = render(() => (
          <UiI18nProvider translate={defaultUiTranslator} locale="en-US" timeZone="UTC" now={() => Date.parse("2026-12-20T12:00:00Z")}><AddFriendSheet
            model={{
              ...model,
              state,
              status: state,
              detail: "request update",
              feedback: {
                time,
                nextActions: [{ id: "review", label: "review update" }, { id: "dismiss", label: "dismiss update" }],
              },
            }}
            onNextAction={onNextAction}
            onSend={onSend}
          /></UiI18nProvider>
        ), host);

        expect(host.querySelector("strong")?.textContent).toBe("nancy");
        expect(host.querySelector('[role="status"]')?.textContent).toContain(state);
        expect(host.querySelector('[role="status"]')?.textContent).toContain("request update");
        expect(host.querySelector("time")?.dateTime).toBe(time.dateTime);
        expect(host.querySelector("time")?.textContent).toBe("1 hour ago");
        expect(host.querySelector("nav, input, textarea")).toBeNull();

        const actions = Array.from(host.querySelectorAll("button"));
        expect(actions.map(button => button.textContent?.trim())).toEqual(["review update", "dismiss update"]);
        actions[1].click();
        expect(onNextAction).toHaveBeenCalledExactlyOnceWith("dismiss");
        expect(onSend).not.toHaveBeenCalled();
        dispose();
      },
    );

    it("keeps a pending request readable and restores editing when composing again", () => {
      const onTabChange = vi.fn();
      const onIntroductionChange = vi.fn();
      const onPeerIdChange = vi.fn();
      const onSend = vi.fn();
      const [current, setCurrent] = createSignal<AddFriendViewModel>({
        ...model, state: "pending", status: "pending", tab: "id", introduction: "hi nancy", peerId: "nancy",
      });
      const dispose = render(() => (
        <AddFriendSheet
          model={current()}
          onTabChange={onTabChange}
          onIntroductionChange={onIntroductionChange}
          onPeerIdChange={onPeerIdChange}
          onSend={onSend}
        />
      ), host);

      const peerId = host.querySelector("input")!;
      const introduction = host.querySelector("textarea")!;
      const send = host.querySelector<HTMLButtonElement>(".hx-button--primary")!;
      const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>("nav button"));
      expect(peerId.value).toBe("nancy");
      expect(peerId.readOnly).toBe(true);
      expect(introduction.value).toBe("hi nancy");
      expect(introduction.readOnly).toBe(true);
      expect(send.disabled).toBe(true);
      expect(tabs.every(button => button.disabled)).toBe(true);

      setCurrent({ ...current(), state: "composing" });
      expect(peerId.readOnly).toBe(false);
      expect(introduction.readOnly).toBe(false);
      expect(tabs[0].disabled).toBe(false);
      expect(send.disabled).toBe(false);
      send.click();
      expect(onSend).toHaveBeenCalledTimes(1);
      dispose();
    });

    it("does not invent feedback or enable actions when data or callbacks are omitted", () => {
      const [current, setCurrent] = createSignal<AddFriendViewModel>({ ...model, state: "expired", status: "expired" });
      const dispose = render(() => <AddFriendSheet model={current()} />, host);

      expect(host.querySelector('[role="status"]')?.textContent).toContain("expired");
      expect(host.querySelector("time, button, textarea")).toBeNull();

      setCurrent({
        ...current(),
        feedback: {
          time: { label: "today", dateTime: "2026-12-20" },
          nextActions: [{ id: "retry", label: "retry" }],
        },
      });
      expect(host.querySelector("button")?.disabled).toBe(true);
      dispose();
    });

    it("cancel and send share a line and send follows trimmed text", () => {
      const onSend = vi.fn();
      const onCancel = vi.fn();
      const [current, setCurrent] = createSignal<AddFriendViewModel>({
        ...model,
        tab: "id",
      });
      const dispose = render(() => (
        <AddFriendSheet
          idOnly
          model={current()}
          onPeerIdChange={value => setCurrent({ ...current(), peerId: value })}
          onSend={onSend}
          onCancel={onCancel}
        />
      ), host);

      const send = host.querySelector<HTMLButtonElement>(".hx-button--primary")!;
      const cancel = host.querySelector<HTMLButtonElement>(".hx-button--secondary")!;
      expect(send.disabled).toBe(true);
      expect(cancel.textContent?.trim()).toBe("cancel");
      expect(send.parentElement?.contains(cancel)).toBe(true);

      const peerId = host.querySelector<HTMLInputElement>("input")!;
      peerId.value = "  ";
      peerId.dispatchEvent(new InputEvent("input", { bubbles: true }));
      expect(send.disabled).toBe(true);

      peerId.value = "  any text  ";
      peerId.dispatchEvent(new InputEvent("input", { bubbles: true }));
      expect(send.disabled).toBe(false);
      peerId.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const form = host.querySelector("form")!;
      form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
      expect(onSend).toHaveBeenCalledTimes(1);

      cancel.click();
      expect(onCancel).toHaveBeenCalledTimes(1);
      dispose();
    });

    it("does not render an empty status badge or status container", () => {
      const [current, setCurrent] = createSignal<AddFriendViewModel>({ ...model, tab: "id", status: "", detail: "" });
      const dispose = render(() => <AddFriendSheet idOnly model={current()} />, host);
      expect(host.querySelector(".hx-sheet__status")).toBeNull();
      setCurrent({ ...current(), detail: "waiting for a response" });
      expect(host.querySelector('[role="status"]')?.textContent).toBe("waiting for a response");
      expect(host.querySelector(".hx-status")).toBeNull();
      dispose();
    });
  });
});
