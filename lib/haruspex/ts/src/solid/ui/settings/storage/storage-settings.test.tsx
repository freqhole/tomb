// @vitest-environment jsdom

import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import { defaultUiTranslator as t } from "../../../../i18n/index.js";
import { StorageSettings, type StorageReport } from "./storage-settings.jsx";

const report: StorageReport = {
  totalBytes: 100,
  kinds: [{ kind: "chat", bytes: 100, chunks: [{ id: "old", kind: "old-chat", bytes: 80 }] }],
};
const deleteChat = t("storage-delete-label", { name: t("storage-chunk-old-chat") });

function mount(onDelete: (id: string) => Promise<number>, viewReport = report) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => <StorageSettings report={viewReport} onDelete={onDelete} />, host);
  const button = (label: string) => {
    const found = Array.from(host.querySelectorAll("button")).find(item =>
      item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
    if (!found) throw new Error(`button not found: ${label}`);
    return found;
  };
  return { host, button, dispose: () => { dispose(); host.remove(); } };
}

describe("storage settings", () => {
  it("requires confirmation, allows cancellation, and reports actual freed bytes", async () => {
    const onDelete = vi.fn(async () => 37);
    const view = mount(onDelete);
    try {
      expect(view.host.querySelector("progress")).toBeNull();
      expect(view.host.querySelector('[role="group"]')).toBeNull();
      view.button(deleteChat).click();
      expect(onDelete).not.toHaveBeenCalled();
      view.button("cancel").click();
      expect(onDelete).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(view.button(deleteChat)));
      view.button(deleteChat).click();
      view.button("confirm delete").click();
      await vi.waitFor(() => expect(view.host.querySelector('[role="status"]')?.textContent).toMatch(/freed.*37/));
      expect(onDelete).toHaveBeenCalledExactlyOnceWith("old");
      expect(view.host.querySelector('[role="group"]')).toBeNull();
    } finally { view.dispose(); }
  });

  it("formats sizes in binary units, including the total and capacity", () => {
    const view = mount(vi.fn(), {
      totalBytes: 1536,
      capacityBytes: 1024 ** 3,
      kinds: [
        { kind: "profile", bytes: 1023, chunks: [] },
        { kind: "chat", bytes: 1024 ** 2, chunks: [] },
        { kind: "apps", bytes: 1024 ** 4, chunks: [] },
      ],
    });
    try {
      const text = view.host.textContent ?? "";
      expect(text).toContain(t("storage-size-kib", { value: 1.5 }));
      expect(text).toContain(t("storage-size-b", { value: 1023 }));
      expect(text).toContain(t("storage-size-mib", { value: 1 }));
      expect(text).toContain(t("storage-size-tib", { value: 1 }));
      expect(view.host.querySelector("progress")?.getAttribute("aria-labelledby")).toBeTruthy();
      expect(text).toContain(t("storage-size-gib", { value: 1 }));
    } finally { view.dispose(); }
  });

  it("keeps the confirmation open and reports a deletion failure", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const onDelete = vi.fn(async () => { throw new Error("unavailable"); });
    const view = mount(onDelete);
    try {
      view.button(deleteChat).click();
      view.button("confirm delete").click();
      await vi.waitFor(() => expect(view.host.querySelector('[role="alert"]')?.textContent).toContain("could not delete"));
      expect(view.host.querySelector('[role="group"]')).not.toBeNull();
      expect(view.host.querySelector('[role="status"]')).toBeNull();
      expect(log).toHaveBeenCalledOnce();
    } finally { view.dispose(); log.mockRestore(); }
  });

  it("prevents duplicate deletion while waiting and reports zero bytes", async () => {
    let finish!: (bytes: number) => void;
    const onDelete = vi.fn(() => new Promise<number>(resolve => { finish = resolve; }));
    const view = mount(onDelete);
    try {
      view.button(deleteChat).click();
      const confirm = view.button("confirm delete");
      confirm.click();
      expect(confirm.disabled).toBe(true);
      confirm.click();
      expect(onDelete).toHaveBeenCalledOnce();
      finish(0);
      await vi.waitFor(() => expect(view.host.querySelector('[role="status"]')?.textContent).toMatch(/freed.*0/));
    } finally { view.dispose(); }
  });

  it("reads as stored data with no deletion when no delete handler is given", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const dispose = render(() => <StorageSettings report={report} />, host);
    try {
      expect(host.querySelectorAll("button")).toHaveLength(0);
      expect(host.textContent).toContain(t("storage-used-on-device"));
      expect(host.textContent).toContain(t("storage-stored-data-note"));
      expect(host.textContent).not.toContain(t("storage-chunk-old-chat"));
    } finally { dispose(); host.remove(); }
  });
});
