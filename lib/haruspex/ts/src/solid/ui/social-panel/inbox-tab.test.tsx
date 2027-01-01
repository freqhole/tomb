// @vitest-environment jsdom

import { render } from "solid-js/web";
import { afterEach, expect, it } from "vitest";
import type { AppDirectory } from "../apps/app-directory.js";
import { makeAdminRequestTrust } from "../../../testing/fixtures/knock-fixtures.js";
import { withAdminRequestTrust } from "../apps/app-knock-trust.js";
import { UiI18nProvider } from "../i18n/context.jsx";
import { InboxTab } from "./inbox-tab.jsx";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

it("shows the same authority trust signal for an app request in the inbox", () => {
  const directory = withAdminRequestTrust({
    apps: [{
      id: "freqhole",
      name: "freqhole",
      access: "admin",
      knocks: [{
        id: "k1",
        person: { id: "node-agnes", name: "agnes", initials: "A", tone: "pink", description: "" },
        trust: { friend: true },
      }],
    }],
  } satisfies AppDirectory, "freqhole", [{
    id: "k1",
    nodeId: "node-agnes",
    name: "agnes",
    message: "",
    status: "pending",
    createdAt: 1,
    trust: makeAdminRequestTrust({ requesterIdentity: "verified-agnes", otherApps: [{ app: "skein", role: "viewer" }] }),
  }]);
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => (
    <UiI18nProvider translate={(key, ...args) => args[0] ? `${key}:${Object.values(args[0]).join(",")}` : key}>
      <InboxTab snapshot={{
        requests: { pendingCount: 0, incoming: [], outgoing: [] },
        groups: { invites: [] },
        limits: { effective: {}, current: {} },
        access: { knocksIn: [], knocksOut: [], consent: [], appGrants: [] },
      } as never} apps={directory} />
    </UiI18nProvider>
  ), host);
  cleanup = () => { dispose(); host.remove(); };

  expect(host.textContent).toContain("apps-knock-other-apps:skein");
  expect(host.textContent).not.toContain("apps-knock-new");
});
