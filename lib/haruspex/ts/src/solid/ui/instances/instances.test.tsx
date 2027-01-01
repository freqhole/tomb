// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectedInstances } from "./connected-instances.jsx";
import { InstanceTrust } from "./instance-trust.jsx";

let host: HTMLDivElement;
let dispose: () => void;
beforeEach(() => { host = document.body.appendChild(document.createElement("div")); });
afterEach(() => { dispose(); host.remove(); });

const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent?.trim() === label)!;

it("edits a rule against stable group and issuer ids and rejects a blank resource", () => {
  const group = { id: "club", name: "record club" };
  const issuer = { id: "rollo-id", name: "rollo" };
  const other = { id: "another-id", name: "rollo" };
  const onSave = vi.fn();
  dispose = render(() => <InstanceTrust groups={[group]} issuers={[issuer, other]} onSave={onSave} onRemove={vi.fn()}
    model={{ rules: [{ id: "rule-1", group, issuer, role: "member", resource: "library" }] }} />, host);
  button("edit trust rule").click();
  const form = host.querySelector("form")!;
  expect(new FormData(form).get("issuer")).toBe(issuer.id);
  expect(new FormData(form).get("role")).toBe("member");
  const resource = form.querySelector("input")!;
  resource.value = " ";
  button("save trust rule").click();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(onSave).not.toHaveBeenCalled();
  form.querySelector<HTMLSelectElement>('[name="issuer"]')!.value = other.id;
  resource.value = " playlists ";
  button("save trust rule").click();
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ group, issuer: other, role: "member", resource: "playlists" }, "rule-1");
});

it("removes only the instance confirmed, not one canceled or sharing its name", () => {
  const onRemove = vi.fn();
  const first = { id: "first", name: "instance", accepts: [], lastSeen: null };
  dispose = render(() => <ConnectedInstances model={{ instances: [first, { ...first, id: "second" }] }} onRemove={onRemove} />, host);
  host.querySelectorAll("button")[0].click();
  button("cancel").click();
  expect(onRemove).not.toHaveBeenCalled();
  host.querySelectorAll("button")[1].click();
  button("confirm removal").click();
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("second");
});
