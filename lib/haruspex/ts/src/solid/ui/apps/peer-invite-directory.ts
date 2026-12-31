import { createEffect, createMemo, createResource, createSignal, on, onCleanup, type Accessor } from "solid-js";
import type { AdminInvite, AdminMember, AdminRequest, AdminResource, GrantableAdminRole, PeerAdmin } from "../../../peer/admin.js";
import type { LocalPeer, PeerSnapshot } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import type { LinkedHostedApp } from "../../../peer/schema.js";
import type { PeerShares } from "../../../peer/shares.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { GrantLifetime } from "../../../panel/view-models/grant-lifetime.js";
import { defaultUiTranslator } from "../../../i18n/index.js";
import { FREQHOLE_ROLE_HIERARCHY } from "../../../permissions/role-table.js";
import { inviteForms, type InviteSharePayload } from "../../../share/codec.js";
import { accentToneFor } from "../../../state/accent-color.js";
import { useT } from "../i18n/context.jsx";
import { withAdminRequestTrust } from "./app-knock-trust.js";
import { inviteExpiry, type AppDirectory, type AppInviteDraft, type AppInviteStatus, type AppInviteView, type AppView } from "./app-directory.js";
import { isMemberAppRowId, memberAppRowId } from "./member-app-directory.js";

type InvitePeer = Pick<LocalPeer, "admin"> & { readonly shares: Pick<PeerShares, "send"> };

interface InviteData {
  invites: AppInviteView[];
  requests: AdminRequest[];
  failed: boolean;
  route?: LinkedHostedApp;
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

function adminFor(peer: Pick<LocalPeer, "admin">, app: Pick<AppView, "id" | "adminRoute">) {
  return app.adminRoute
    ? peer.admin(resource(app.adminRoute.app), app.adminRoute.authority)
    : peer.admin(resource(app.id));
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

async function loadAdminApp(peer: Pick<LocalPeer, "admin">, row: Omit<AppView, "access">): Promise<AppView> {
  const admin = await adminFor(peer, row);
  const [members, requests, expiring] = await Promise.all([
    listMembers(admin), admin.requests.list(), admin.requests.expiry().then(() => true, () => false),
  ]);
  const app: AppView = {
    ...row,
    access: "admin",
    roles: FREQHOLE_ROLE_HIERARCHY,
    members: members.filter(member => member.status === "active").map(({ id, name, role }) => ({
      person: appAccountPerson(id, name.trim() && name !== id ? name : defaultUiTranslator("people-presence-unknown")), role,
    })),
    knocks: requests.filter(request => request.status === "pending").map(request => ({
      id: request.id,
      person: appAccountPerson(request.trust?.requesterIdentity ?? request.nodeId ?? request.id, request.name),
      ...(request.message.trim() ? { message: request.message } : {}),
      receivedAt: request.createdAt,
    })),
  };
  const loaded = withAdminRequestTrust({ apps: [app] }, app.id, requests).apps[0];
  if (expiring) expiringRows.add(loaded);
  return loaded;
}

// rows whose exact app or route confirmed enforced absolute expiry; a reload replaces the row.
const expiringRows = new WeakSet<AppView>();

/** the last day the access lasts, through the end of that local day; null for a choice the host cannot enforce. */
function untilMillis(lifetime: GrantLifetime | undefined): number | null | undefined {
  if (!lifetime || lifetime.kind === "never") return undefined;
  const day = lifetime.kind === "until" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(lifetime.at) : null;
  return day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + 1).getTime() : null;
}

/** a route locates the host; successful admin reads establish whether to offer the existing controls. */
export function createPeerAppDirectory(
  peer: Pick<LocalPeer, "admin" | "administeredResources" | "apps"> & Partial<Pick<RemotePeer, "linkedHostedApps">>,
  revision: Accessor<number | false>,
  options?: {
    snapshot: Accessor<PeerSnapshot>;
    refresh: Accessor<number>;
    current: Accessor<boolean>;
    nameOf: (authority: string) => string | undefined;
  },
) {
  const [errors, setErrors] = createSignal<Readonly<Record<string, string | undefined>>>({});
  const [loaded, { refetch }] = createResource(revision, async () => {
    const resources = await peer.administeredResources().catch(() => []);
    const hosted = resources.filter(resource => resource.kind === "app");
    if (!hosted.length) return [];
    const registrations = await peer.apps.list().catch(() => undefined);
    const results = await Promise.allSettled(hosted.map(resource => {
      const registration = registrations?.ok ? registrations.value.find(app => app.id === resource.id) : undefined;
      return loadAdminApp(peer, { ...registration, id: resource.id, name: registration?.name ?? resource.id });
    }));
    return results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  });

  const [routed, setRouted] = createSignal<ReadonlyMap<string, AppView>>(new Map());
  const invalidateRoute = (appId: string, route: LinkedHostedApp) => {
    if (routed().get(appId)?.adminRoute !== route) return;
    const next = new Map(routed());
    next.delete(appId);
    setRouted(next);
  };
  if (options) {
    const generations = new Map<LinkedHostedApp["authority"], { signature: string }>();
    onCleanup(() => generations.clear());
    // bridge inventory emits a changed event even for a read. refresh on a new panel opening
    // or changed route evidence, not on every snapshot returned in response to that event.
    createEffect(on([options.current, options.snapshot, options.refresh], ([ready, { devices, access }, refresh]) => {
      if (!ready) return;
      const { entries, currentKey } = devices;
      const blocked = devices.frozen || devices.retired || devices.rulesTooNew ||
        (entries.length > 0 && !entries.some(row => row.key === currentKey && row.status === "active"));
      const siblings = new Set(entries.filter(row => !blocked && row.key !== currentKey && row.status === "active").map(row => row.key));
      const excluded = new Set([currentKey, ...entries.filter(row => row.status !== "active").map(row => row.key)]);
      const joinedApps = blocked ? [] : (access?.joinedApps ?? []).filter(row => !excluded.has(row.authority));
      const inventory = peer.linkedHostedApps;
      const hosts = new Set([...(inventory ? siblings : []), ...joinedApps.map(row => row.authority)]);
      const clear = new Set(generations.keys());
      for (const authority of hosts) {
        const joined = new Map(joinedApps.filter(row => row.authority === authority).map(row => [row.app, row]));
        const sibling = siblings.has(authority);
        const signature = JSON.stringify([currentKey, refresh, sibling, [...joined.values()]]);
        if (generations.get(authority)?.signature === signature) {
          clear.delete(authority);
          continue;
        }
        const generation = { signature };
        generations.set(authority, generation);
        const load = async (route: LinkedHostedApp) => {
          if (route.authority !== authority || generations.get(authority) !== generation) return;
          const id = memberAppRowId(route.authority, route.app);
          const device = entries.find(row => row.key === authority);
          const result = await loadAdminApp(peer, {
            id, name: joined.get(route.app)?.title ?? route.app, authority: device?.label ?? options.nameOf(authority),
            adminRoute: { ...route },
          }).catch(() => undefined);
          if (generations.get(authority) === generation && result) setRouted(rows => new Map(rows).set(id, result));
        };
        for (const row of joined.values()) void load(row);
        if (sibling && inventory) void inventory(authority).then(rows => rows?.forEach(row => {
          if (!joined.has(row.app)) void load(row);
        })).catch(() => {});
      }
      for (const authority of clear) if (!hosts.has(authority)) generations.delete(authority);
      if (clear.size) setRouted(rows => new Map([...rows].filter(([, app]) => app.adminRoute && !clear.has(app.adminRoute.authority))));
    }));
  }

  const local = () => revision() !== false ? loaded.latest ?? [] : [];
  async function run(appId: string, command: (admin: PeerAdmin) => Promise<void>) {
    const routedApp = routed().get(appId);
    if (routedApp?.adminRoute) {
      if (!options?.current()) return;
      try {
        const admin = await adminFor(peer, routedApp);
        if (!options.current() || routed().get(appId) !== routedApp) return;
        await command(admin);
        if (routed().get(appId) !== routedApp) return;
        const updated = await loadAdminApp(peer, routedApp);
        if (routed().get(appId) === routedApp) setRouted(rows => new Map(rows).set(appId, updated));
      } catch {
        invalidateRoute(appId, routedApp.adminRoute);
      }
      return;
    }
    if (options && isMemberAppRowId(appId)) return;
    const app = local().find(app => app.id === appId);
    if (!app) return;
    let error: string | undefined;
    try {
      await command(await adminFor(peer, app));
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    setErrors(current => ({ ...current, [appId]: error }));
    await refetch();
  }

  const canSetLifetime = (appId: string) => {
    const app = routed().get(appId) ?? local().find(row => row.id === appId);
    return app !== undefined && expiringRows.has(app);
  };
  const onKnockDecision: NonNullable<AppDirectory["onKnockDecision"]> = (appId, requestId, decision, role = "viewer", lifetime) => {
    if (decision === "approve") {
      const expiresAt = untilMillis(lifetime);
      // never drop a chosen end date: an approval without it would last forever.
      if (expiresAt === null || (expiresAt !== undefined && !canSetLifetime(appId))) return;
      if (grantableRole(role)) {
        void run(appId, admin => admin.requests.decide(requestId, { kind: "accept", role, ...expiresAt === undefined ? {} : { expiresAt } }));
      }
    } else {
      void run(appId, admin => admin.requests.decide(requestId, { kind: decision === "decline" ? "deny" : "ignore" }));
    }
  };

  return {
    get apps() {
      return [...local().map(app => ({ ...app, error: errors()[app.id] })), ...routed().values()];
    },
    invalidateRoute,
    onKnockDecision,
    requestActionsFor: (appId: string) => ({ onKnockDecision, canSetLifetime: canSetLifetime(appId) }),
    onMemberRole(appId, id, role) {
      if (role === "blocked" || grantableRole(role)) void run(appId, admin => admin.members.changeRole(id, role));
    },
    onRemoveMember: (appId, id) => void run(appId, admin => admin.members.remove(id)),
  } satisfies AppDirectory & { invalidateRoute: typeof invalidateRoute };
}

/** binds app invite UI actions to the selected app's authority, never the panel's hosting app. */
export function createPeerInviteDirectory(
  source: Accessor<AppDirectory | undefined>,
  peer: InvitePeer,
  hostShareConfig: Accessor<ShareConfig | undefined> = () => undefined,
  readRequestTrust: Accessor<boolean> = () => true,
  routing?: { current: Accessor<boolean>; invalidateRoute: (id: string, route: LinkedHostedApp) => void; loadOnOpen?: boolean },
) {
  const t = useT();
  const [data, setData] = createSignal<Readonly<Record<string, InviteData>>>({});
  const revisions = new Map<string, number>();
  const administeredApp = (id: string) => {
    const routed = routing !== undefined && isMemberAppRowId(id);
    return source()?.apps.find(app => app.id === id && app.access === "admin" && Boolean(app.adminRoute) === routed);
  };
  const isCurrent = (app: AppView) => {
    const next = administeredApp(app.id);
    return next !== undefined && next.adminRoute === app.adminRoute;
  };
  const write = async <T>(app: AppView, command: (admin: PeerAdmin) => Promise<T>) => {
    if (app.adminRoute && !routing?.current()) return undefined;
    try {
      const admin = await adminFor(peer, app);
      if (app.adminRoute && (!routing?.current() || !isCurrent(app))) return undefined;
      return await command(admin);
    } catch (error) {
      if (app.adminRoute) routing?.invalidateRoute(app.id, app.adminRoute);
      throw error;
    }
  };
  const refresh = async (appId: string) => {
    const app = administeredApp(appId);
    if (!app) return;
    const fetchTrust = readRequestTrust();
    const revision = (revisions.get(appId) ?? 0) + 1;
    revisions.set(appId, revision);
    try {
      const admin = await adminFor(peer, app);
      if (!isCurrent(app)) return;
      const [inviteResult, requestResult] = await Promise.allSettled([
        admin.invites.list(), fetchTrust ? admin.requests.list() : Promise.resolve([]),
      ]);
      if (inviteResult.status === "rejected") throw inviteResult.reason;
      const requests = requestResult.status === "fulfilled" ? requestResult.value : [];
      if (!isCurrent(app)) return;
      const views = await Promise.all(inviteResult.value.filter(invite => inviteRole(invite.role))
        .map(invite => viewInvite(invite, admin, app, hostShareConfig() ?? {})));
      const invites = views.map(({ view }) => view);
      const failed = requestResult.status === "rejected" || views.some(view => view.failed);
      if (isCurrent(app) && revisions.get(appId) === revision) {
        setData(current => ({ ...current, [appId]: { invites, requests, failed, route: app.adminRoute } }));
      }
    } catch {
      if (isCurrent(app) && revisions.get(appId) === revision) {
        if (app.adminRoute) routing?.invalidateRoute(appId, app.adminRoute);
        setData(current => ({ ...current, [appId]: { invites: [], requests: [], failed: true } }));
      }
    }
  };

  let observedRoutes = new Map<string, LinkedHostedApp>();
  let previousConfig: ShareConfig | undefined;
  createEffect(() => {
    const apps = source()?.apps.filter(app => app.access === "admin") ?? [];
    const config = hostShareConfig();
    const previous = observedRoutes;
    observedRoutes = new Map();
    setData(current => Object.fromEntries(apps.flatMap(app =>
      current[app.id] && current[app.id].route === app.adminRoute ? [[app.id, current[app.id]]] : [])));
    for (const { id, adminRoute } of apps) {
      if (adminRoute) observedRoutes.set(id, adminRoute);
      if (routing?.loadOnOpen !== false && (!adminRoute || previous.get(id) !== adminRoute || previousConfig !== config)) void refresh(id);
    }
    previousConfig = config;
  });

  const createInvite = async (appId: string, draft: AppInviteDraft): Promise<AppInviteView | undefined> => {
    const { role } = draft;
    if (!inviteRole(role)) throw new Error("this app's invite role is unavailable");
    const app = administeredApp(appId);
    if (!app) return undefined;
    const uses = draft.maxUses ?? (draft.recipient === undefined ? 0 : 1);
    const expiresHours = draft.expiresInHours ?? (draft.expiresInDays === undefined ? undefined : draft.expiresInDays * 24);
    const created = await write(app, async admin => {
      const [code] = await admin.invites.generate({
        role,
        uses,
        ...(draft.recipient === undefined ? {} : { recipient: draft.recipient }),
        ...(expiresHours === undefined ? {} : { expiresHours }),
      });
      if (code && isCurrent(app)) return { code, payload: await admin.invites.payload(code) };
    });
    if (!created || !isCurrent(app)) return undefined;
    const view: AppInviteView = {
      id: created.code,
      role,
      link: inviteLink(created.payload, app, hostShareConfig() ?? {}),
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
    const app = administeredApp(appId);
    if (!app) return;
    await write(app, admin => admin.invites.revoke(inviteId));
    await refresh(appId);
  };

  const changeInviteRole = async (appId: string, inviteId: string, role: string) => {
    if (!inviteRole(role)) throw new Error("this app's invite role is unavailable");
    const app = administeredApp(appId);
    if (!app) return;
    await write(app, admin => admin.invites.changeRole(inviteId, role));
    await refresh(appId);
  };

  const sendInvite: NonNullable<AppDirectory["onSendInvite"]> = async (appId, inviteId, friendId) => {
    const app = administeredApp(appId);
    const cached = data()[appId];
    const invite = app && cached && cached.route === app.adminRoute && cached.invites.find(row => row.id === inviteId);
    if (!app || (app.adminRoute && !routing?.current()) ||
      !invite || !friendId || invite.recipient !== friendId || invite.maxUses !== 1) {
      return { ok: false, reason: "invalid_share", detail: "recipient-bound invite unavailable" };
    }
    const expiresAt = inviteExpiry(invite);
    if (invite.status === "expired" || (invite.expiresAt !== undefined &&
      (expiresAt === undefined || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()))) {
      return { ok: false, reason: "expired", detail: "invite has expired or has an invalid expiry" };
    }
    if (invite.status !== "open" || invite.uses !== 0 || !invite.link) {
      return { ok: false, reason: "invalid_share", detail: "recipient-bound invite unavailable" };
    }
    const result = await peer.shares.send({
      recipients: [{ kind: "friend", peer: friendId }],
      appId: app.adminRoute?.app ?? app.id,
      summary: { title: t("apps-invite-title", { app: app.name }), subtitle: invite.role },
      payloadRef: { target: "app", url: invite.link },
      ...(expiresAt === undefined ? {} : { expiresAt }),
    });
    if (!result.ok) return result;
    const { delivered, deferred, failed } = result.value.delivery;
    return delivered.length === 1 && delivered[0] === friendId && !deferred.length && !failed.length
      ? { ok: true }
      : { ok: false, reason: "unreachable", detail: "invite was not delivered to the friend" };
  };

  const directory = createMemo<AppDirectory | undefined>(() => {
    const base = source();
    if (!base) return undefined;
    const rows = data();
    const apps = base.apps.map(app => {
      const loaded = app.access === "admin" && rows[app.id]?.route === app.adminRoute ? rows[app.id] : undefined;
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
      onSendInvite: sendInvite,
    };
  });

  return { directory, refresh, sendInvite };
}

