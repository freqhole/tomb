// @vitest-environment jsdom

import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { AccessApprovalView } from "../../../panel/view-models/groups.js";
import { AccessApproval } from "./access-approval.jsx";

it("blocks invalid lifetime drafts and approves with the selected lifetime", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const decision = vi.fn();
  const [lifetime, setLifetime] = createSignal<AccessApprovalView["lifetime"]>({ kind: "never" });
  const dispose = render(() => <AccessApproval
    request={{ person: { id: "nancy", name: "nancy", initials: "n", tone: "pink", description: "" }, resource: "record club", message: "may i join?",
      role: "member", roles: ["member", "admin"], decision: "pending", lifetime: lifetime() }}
    onRoleChange={vi.fn()} onLifetimeChange={setLifetime} onDecision={decision}
  />, host);
  try {
    const approve = host.querySelector<HTMLButtonElement>(".hx-approve-as > button")!;
    const [never, until] = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"]:last-child > [role="radio"]')).slice(-3);
    expect(never.getAttribute("aria-checked")).toBe("true");
    never.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(until.getAttribute("aria-checked")).toBe("true");
    const date = host.querySelector<HTMLInputElement>('input[type="date"]')!;
    date.value = "2000-01-01";
    date.dispatchEvent(new Event("input", { bubbles: true }));
    expect(host.querySelector("[data-field-error]")?.textContent).toBe("enter today or a future date");
    expect(approve.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>(".hx-button--secondary")?.disabled).toBe(false);

    until.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    const days = host.querySelector<HTMLInputElement>('input[type="number"]')!;
    for (const value of ["", "0", "1.5", "3651", "1", "3650", "90"]) {
      days.value = value;
      days.dispatchEvent(new Event("input", { bubbles: true }));
      expect(approve.disabled).toBe(["", "0", "1.5", "3651"].includes(value));
    }
    approve.click();
    expect(decision).toHaveBeenCalledExactlyOnceWith("approved", "member", { kind: "inactive", days: 90 });
  } finally {
    dispose();
    host.remove();
  }
});
