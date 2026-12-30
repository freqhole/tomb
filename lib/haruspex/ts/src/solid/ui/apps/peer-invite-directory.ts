import { createEffect, createMemo, createResource, createSignal, type Accessor } from "solid-js";
import type { AdminInvite, AdminMember, AdminRequest, AdminResource, GrantableAdminRole, PeerAdmin } from "../../../peer/admin.js";
import type { LocalPeer } from "../../../peer/api.js";
import type { PeerShares } from "../../../peer/shares.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { FREQHOLE_ROLE_HIERARCHY } from "../../../permissions/role-table.js";
import { inviteForms, type InviteSharePayload } from "../../../share/codec.js";
import { accentToneFor } from "../../../state/accent-color.js";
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

/** a person for an app account or requester, with a tone that stays put for the same id. */
export function appAccountPerson(id: string, username: string): PersonView {
  const name = username.trim() || id.slice(0, 12);
  return {
    id,
    name,
    initials: name.split(/\s+/).slice(0, 2).map(word => [...word][0] ?? "").join("").toUpperCase(),
    tone: accentToneFor(id),
    description: "",
  };
}

const grantableRole = (role: string): role is GrantableAdminRole => role === "admin" || inviteRole(role);

async function listMembers(admin: PeerAdmin): Promise<AdminMember[]> {
  const members: AdminMember[] = [];
  const limit = 50;
  for (let offset = 0; ; offset += limit) {
    const page = await admin.members.list({ limit, offset });
    members.push(...page);
    if (page.length < limit) return members;
  }
}

/** only the peer's authenticated local app authorities contribute admin rows. */
export function createPeerAppDirectory(
  peer: Pick<LocalPeer, "admin" | "administeredResources" | "apps">,
  revision: Accessor<number | false>,
): AppDirectory {
  const [errors, setErrors] = createSignal<Readonly<Record<string, string | undefined>>>({});
  const [loaded, { refetch }] = createResource(revision, async () => {
    const resources = await peer.administeredResources().catch(() => []);
    const hosted = resources.filter(resource => resource.kind === "app");
    if (!hosted.length) return [];
    const registrations = await peer.apps.list().catch(() => undefined);
    const results = await Promise.allSettled(hosted.map(async resource => {
      const admin = await peer.admin(resource);
      const [members, requests] = await Promise.all([listMembers(admin), admin.requests.list()]);
      const registration = registrations?.ok ? registrations.value.find(app => app.id === resource.id) : undefined;
      const app: AppView = {
        ...registration,
        id: resource.id,
        name: registration?.name ?? resource.id,
        access: "admin",
        roles: FREQHOLE_ROLE_HIERARCHY,
        members: members.filter(member => member.status === "active").map(({ id, name, role }) => ({
          person: appAccountPerson(id, name), role,
        })),
        knocks: requests.filter(request => request.status === "pending").map(request => ({
          id: request.id,
          person: appAccountPerson(request.trust?.requesterIdentity ?? request.nodeId ?? request.id, request.name),
          ...(request.message.trim() ? { message: request.message } : {}),
          receivedAt: request.createdAt,
        })),
      };
      return withAdminRequestTrust({ apps: [app] }, app.id, requests).apps;
    }));
    return results.flatMap(result => result.status === "fulfilled" ? result.value : []);
  });

  const enabled = createMemo(() => revision() !== false);
  const apps = () => enabled() ? loaded.latest ?? [] : [];
  async function run(appId: string, command: (admin: PeerAdmin) => Promise<void>) {
    if (!apps().some(app => app.id === appId)) return;
    let error: string | undefined;
    try {
      await command(await peer.admin(resource(appId)));
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    setErrors(current => ({ ...current, [appId]: error }));
    await refetch();
  }

  return {
    get apps() { return apps().map(app => ({ ...app, error: errors()[app.id] })); },
    onKnockDecision(appId, requestId, decision, role = "viewer") {
      if (decision === "approve") {
        if (grantableRole(role)) void run(appId, admin => admin.requests.decide(requestId, { kind: "accept", role }));
      } else {
        void run(appId, admin => admin.requests.decide(requestId, { kind: decision === "decline" ? "deny" : "ignore" }));
      }
    },
    onMemberRole(appId, id, role) {
      if (role === "blocked" || grantableRole(role)) void run(appId, admin => admin.members.changeRole(id, role));
    },
    onRemoveMember: (appId, id) => void run(appId, admin => admin.members.remove(id)),
  };
}

/** binds app invite UI actions to the selected app's authority, never the panel's hosting app. */
export function createPeerInviteDirectory(
  source: Accessor<AppDirectory | undefined>,
  peer: InvitePeer,
  hostShareConfig: Accessor<ShareConfig | undefined> = () => undefined,
  readRequestTrust: Accessor<boolean> = () => true,
) {
  const [data, setData] = createSignal<Readonly<Record<string, InviteData>>>({});
  const revisions = new Map<string, number>();
  const administeredApp = (id: string) => source()?.apps.find(app => app.id === id && app.access === "admin");
  const refresh = async (appId: string) => {
    const app = administeredApp(appId);
    if (!app) return;
    const fetchTrust = readRequestTrust();
    const revision = (revisions.get(appId) ?? 0) + 1;
    revisions.set(appId, revision);
    try {
      const admin = await peer.admin(resource(appId));
      const [inviteResult, requestResult] = await Promise.allSettled([
        admin.invites.list(), fetchTrust ? admin.requests.list() : Promise.resolve([]),
      ]);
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
    if (!administeredApp(appId)) return undefined;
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
    const app = administeredApp(appId);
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
    if (!administeredApp(appId)) return;
    await (await peer.admin(resource(appId))).invites.revoke(inviteId);
    await refresh(appId);
  };

  const changeInviteRole = async (appId: string, inviteId: string, role: string) => {
    if (!inviteRole(role)) throw new Error("this app's invite role is unavailable");
    if (!administeredApp(appId)) return;
    await (await peer.admin(resource(appId))).invites.changeRole(inviteId, role);
    await refresh(appId);
  };

  const sendInvite: NonNullable<AppDirectory["onSendInvite"]> = async (appId, inviteId, friendId) => {
    const app = administeredApp(appId);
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
      const loaded = app.access === "admin" ? rows[app.id] : undefined;
      const withInvites = loaded ? { ...app, invites: loaded.invites, inviteError: loaded.failed } : app;
      return loaded && readRequestTrust()
        ? withAdminRequestTrust({ apps: [withInvites] }, app.id, loaded.requests).apps[0] ?? withInvites : withInvites;
    });
    return {
      ...base,
      apps,
      onCreateInvite: createInvite,
      onRevokeInvite: revokeInvite,
      onChangeInviteRole: changeInviteRole,
    };
  });

  // `sendInvite` stays off the directory, which hides "send to a friend", until `peer.shares.send` delivers.
  return { directory, refresh, sendInvite };
}

