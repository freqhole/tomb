import { createEffect, createMemo, createSignal, type Accessor } from "solid-js";
import type { AdminInvite, AdminRequest, AdminResource, PeerAdmin } from "../../../peer/admin.js";
import type { LocalPeer } from "../../../peer/api.js";
import type { PeerShares } from "../../../peer/shares.js";
import { inviteForms, type InviteSharePayload } from "../../../share/codec.js";
import { withAdminRequestTrust } from "./app-knock-trust.js";
import type { AppDirectory, AppInviteDraft, AppInviteStatus, AppInviteView, AppView } from "./app-directory.js";

type InvitePeer = Pick<LocalPeer, "admin"> & { readonly shares: Pick<PeerShares, "send"> };

interface InviteData {
  invites: AppInviteView[];
  requests: AdminRequest[];
  failed: boolean;
}

type ShareConfig = Pick<AppView, "shareUrls" | "deepLinks">;

function inviteLink(payload: InviteSharePayload, app: ShareConfig, host: ShareConfig): string {
  const appForms = inviteForms(payload, app);
  if (appForms.https || appForms.scheme) return appForms.qr;
  return inviteForms(payload, host).qr;
}

function inviteStatus(invite: AdminInvite): AppInviteStatus {
  switch (invite.status) {
    case "expired": return "expired";
    case "used_up":
      return "used";
    case "revoked": return "revoked";
    case "available": return "open";
    default:
      if (invite.expiresAt !== undefined && invite.expiresAt <= Date.now()) return "expired";
      if (!invite.active) return "revoked";
      if (invite.maxUses !== undefined && invite.maxUses > 0 && (invite.uses ?? 0) >= invite.maxUses) return "used";
      return "open";
  }
}

async function viewInvite(adminInvite: AdminInvite, admin: PeerAdmin, app: AppView, host: ShareConfig) {
  const status = inviteStatus(adminInvite);
  let link = "";
  let failed = false;
  if (status === "open") {
    try {
      const payload = await admin.invites.payload(adminInvite.code);
      link = inviteLink(payload, app, host);
    } catch {
      failed = true;
    }
  }
  const view: AppInviteView = {
    id: adminInvite.code,
    role: adminInvite.role,
    link,
    status,
    uses: adminInvite.uses ?? 0,
    ...(adminInvite.maxUses !== undefined && adminInvite.maxUses > 0 ? { maxUses: adminInvite.maxUses } : {}),
    ...(adminInvite.expiresAt !== undefined ? { expiresAt: adminInvite.expiresAt } : {}),
    ...(adminInvite.recipient === undefined ? {} : { recipient: adminInvite.recipient }),
  };
  return { view, failed };
}

function inviteRole(role: string): role is "viewer" | "member" {
  return role === "viewer" || role === "member";
}

function resource(appId: string): AdminResource {
  return { kind: "app", id: appId };
}

/** binds app invite UI actions to the selected app's authority, never the panel's hosting app. */
export function createPeerInviteDirectory(
  source: Accessor<AppDirectory | undefined>,
  peer: InvitePeer,
  hostShareConfig: Accessor<ShareConfig | undefined> = () => undefined,
) {
  const [data, setData] = createSignal<Readonly<Record<string, InviteData>>>({});
  const revisions = new Map<string, number>();
  const refresh = async (appId: string) => {
    const app = source()?.apps.find(entry => entry.id === appId);
    if (!app || app.access !== "admin") return;
    const revision = (revisions.get(appId) ?? 0) + 1;
    revisions.set(appId, revision);
    try {
      const admin = await peer.admin(resource(appId));
      const [inviteResult, requestResult] = await Promise.allSettled([admin.invites.list(), admin.requests.list()]);
      if (inviteResult.status === "rejected") throw inviteResult.reason;
      const requests = requestResult.status === "fulfilled" ? requestResult.value : [];
      const views = await Promise.all(inviteResult.value.filter(invite => inviteRole(invite.role))
        .map(invite => viewInvite(invite, admin, app, hostShareConfig() ?? {})));
      const invites = views.map(({ view }) => view);
      const failed = requestResult.status === "rejected" || views.some(view => view.failed);
      if (revisions.get(appId) === revision) setData(current => ({ ...current, [appId]: { invites, requests, failed } }));
    } catch {
      if (revisions.get(appId) === revision) {
        setData(current => ({ ...current, [appId]: { invites: [], requests: [], failed: true } }));
      }
    }
  };

  createEffect(() => {
    const ids = source()?.apps.filter(app => app.access === "admin").map(app => app.id) ?? [];
    hostShareConfig();
    for (const appId of ids) void refresh(appId);
  });

  const createInvite = async (appId: string, draft: AppInviteDraft): Promise<AppInviteView | undefined> => {
    if (!inviteRole(draft.role)) throw new Error("this app's invite role is unavailable");
    const admin = await peer.admin(resource(appId));
    const uses = draft.maxUses ?? (draft.recipient === undefined ? 0 : 1);
    const expiresHours = draft.expiresInHours ?? (draft.expiresInDays === undefined ? undefined : draft.expiresInDays * 24);
    const [code] = await admin.invites.generate({
      role: draft.role,
      uses,
      ...(draft.recipient === undefined ? {} : { recipient: draft.recipient }),
      ...(expiresHours === undefined ? {} : { expiresHours }),
    });
    if (!code) return undefined;
    const payload = await admin.invites.payload(code);
    const app = source()?.apps.find(entry => entry.id === appId);
    if (!app) return undefined;
    const view: AppInviteView = {
      id: code,
      role: draft.role,
      link: inviteLink(payload, app, hostShareConfig() ?? {}),
      status: "open",
      uses: 0,
      ...(uses === 0 ? {} : { maxUses: uses }),
      ...(expiresHours === undefined ? {} : { expiresAt: Date.now() + expiresHours * 3_600_000 }),
      ...(draft.recipient === undefined ? {} : { recipient: draft.recipient }),
    };
    await refresh(appId);
    return view;
  };

  const revokeInvite = async (appId: string, inviteId: string) => {
    await (await peer.admin(resource(appId))).invites.revoke(inviteId);
    await refresh(appId);
  };

  const changeInviteRole = async (appId: string, inviteId: string, role: string) => {
    if (!inviteRole(role)) throw new Error("this app's invite role is unavailable");
    await (await peer.admin(resource(appId))).invites.changeRole(inviteId, role);
    await refresh(appId);
  };

  const sendInvite: NonNullable<AppDirectory["onSendInvite"]> = async (appId, inviteId, friendId) => {
    const app = directory()?.apps.find(entry => entry.id === appId);
    const invite = data()[appId]?.invites.find(row => row.id === inviteId);
    if (!app || !invite || invite.status !== "open" || !invite.link || invite.recipient !== friendId) {
      return { ok: false, reason: "invalid_share", detail: "recipient-bound invite unavailable" };
    }
    const result = await peer.shares.send({
      recipients: [{ kind: "friend", peer: friendId }],
      appId,
      summary: { title: `invite to ${app.name}`, subtitle: invite.role },
      payloadRef: { target: "app", url: invite.link },
      ...(invite.expiresAt ? { expiresAt: typeof invite.expiresAt === "number" ? invite.expiresAt : Date.parse(invite.expiresAt) } : {}),
    });
    if (!result.ok) return result;
    return result.value.delivery.delivered.some(key => key === friendId)
      ? { ok: true }
      : { ok: false, reason: "unreachable", detail: "invite was not delivered to the friend" };
  };

  const directory = createMemo<AppDirectory | undefined>(() => {
    const base = source();
    if (!base) return undefined;
    const rows = data();
    const apps = base.apps.map(app => {
      const loaded = rows[app.id];
      const withInvites = loaded ? { ...app, invites: loaded.invites, inviteError: loaded.failed } : app;
      return loaded ? withAdminRequestTrust({ ...base, apps: [withInvites] }, app.id, loaded.requests).apps[0] ?? withInvites : withInvites;
    });
    return {
      ...base,
      apps,
      onCreateInvite: createInvite,
      onRevokeInvite: revokeInvite,
      onChangeInviteRole: changeInviteRole,
      onSendInvite: sendInvite,
    };
  });

  return { directory, refresh };
}

