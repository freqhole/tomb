// the panel's app directory over real app hosts: the admin commands of the apps this person
// administers (details, members, access requests) and the knock requester for the rest.

import { createSignal, type Accessor } from "solid-js";
import type { z } from "zod";
import { adminErrorMessage, type AdminDispatch } from "../../admin/dispatch.js";
import type { KnockRow } from "../../admin/knocks.js";
import { adminUserOps, type AdminUserSummary } from "../../admin/users.js";
import { sendKnock } from "../../knock/requester.js";
import type { KnockScope, KnockStore, KnockTransport } from "../../knock/types.js";
import type { PersonView } from "../../panel/view-models/add-friend.js";
import { accentToneFor } from "../../state/accent-color.js";
import { imageSchema, serverInfoSchema } from "./schema.js";
import type {
  AppAccess, AppDetailsPatch, AppDirectory, AppKnockDecision, AppKnockView, AppMemberView, AppRole, AppView,
} from "../ui/apps/app-directory.js";

/** one app the panel can show, and how to reach it. */
export interface AppHost {
  id: string;
  /** what the panel shows until (or unless) the app reports its own details. */
  name: string;
  icon?: string;
  description?: string;
  /** optional app-registered link forms used when this app issues an invite. */
  shareUrls?: readonly string[];
  deepLinks?: readonly string[];
  /** the app's admin commands; set only when this person administers it. */
  admin?: AdminDispatch;
  /** how this person relates to an app they do not administer; default "none". */
  access?: Exclude<AppAccess, "admin">;
  /** how to ask the app for access; without it no request is offered. */
  knock?: { store: KnockStore; transport: KnockTransport; nodeId: string; scope?: KnockScope };
}

export interface AppHostDirectoryOptions {
  /** an administered host added later loads on `refresh(appId)`. */
  hosts: readonly AppHost[] | Accessor<readonly AppHost[]>;
  usedBy?: AppDirectory["usedBy"];
  /** the role an approved request is granted when the admin picked none; default "member". */
  approveRole?: string;
  /** the person an app account or request shows as; default derives one from the username. */
  person?: (appId: string, account: { id: string; username: string }) => PersonView;
  /** fired when an app command fails, after the failure is set on the app's view. */
  onError?: (appId: string, action: string, error: unknown) => void;
  /** a fresh knock id; default `crypto.randomUUID()`. */
  knockId?: () => string;
}

export interface AppHostDirectory extends AppDirectory {
  /** re-reads one administered app's details, members and requests, or every one's. */
  refresh(appId?: string): Promise<void>;
}

interface AdminState {
  name?: string;
  description?: string;
  icon?: string;
  members?: readonly AppMemberView[];
  knocks?: readonly (AppKnockView & { row: KnockRow })[];
  /** member person id to app user id. */
  userIds?: ReadonlyMap<string, string>;
}

interface AppState {
  admin?: AdminState;
  pending?: boolean;
  ignored?: ReadonlySet<string>;
  error?: string;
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

/** the mime type of base64 image bytes, from their first few characters. */
function imageDataUrl(data: string): string {
  const mime = data.startsWith("iVBOR") ? "image/png"
    : data.startsWith("/9j/") ? "image/jpeg"
    : data.startsWith("R0lGOD") ? "image/gif"
    : data.startsWith("PHN2") || data.startsWith("PD94") ? "image/svg+xml"
    : "image/webp";
  return `data:${mime};base64,${data}`;
}

// root administers the app like any admin; every other role keeps the name the app gave it.
const appRole = (role: string): AppRole => role === "root" ? "admin" : role;

/** binds `AppDirectory` to app hosts; call it inside a component or root. */
export function createAppHostDirectory(options: AppHostDirectoryOptions): AppHostDirectory {
  const hosts = typeof options.hosts === "function" ? options.hosts : () => options.hosts as readonly AppHost[];
  const host = (appId: string) => hosts().find(entry => entry.id === appId);
  const person = options.person ?? ((_appId: string, account: { id: string; username: string }) =>
    appAccountPerson(account.id, account.username));
  const [states, setStates] = createSignal<Readonly<Record<string, AppState>>>({});
  const update = (appId: string, change: (state: AppState) => AppState) =>
    setStates(current => ({ ...current, [appId]: change(current[appId] ?? {}) }));

  const fail = (appId: string, action: string, error: unknown) => {
    update(appId, state => ({ ...state, error: adminErrorMessage(error) }));
    options.onError?.(appId, action, error);
  };

  /** runs one app command; a failure lands on the app's view, a success clears it and reloads. */
  async function run(appId: string, action: string, command: (admin: AdminDispatch) => Promise<unknown>) {
    const admin = host(appId)?.admin;
    if (!admin) return;
    try {
      await command(admin);
      update(appId, ({ error: _error, ...state }) => state);
      await load(appId);
    } catch (error) {
      fail(appId, action, error);
    }
  }

  async function readIcon(admin: AdminDispatch, info: z.infer<typeof serverInfoSchema>) {
    if (!info.image_blob_id && !info.image_url) return undefined;
    try {
      return imageDataUrl(imageSchema.parse(await admin.dispatchOrThrow("server_get_image_thumbnail")).data);
    } catch {
      return info.image_url && /^(https?:|data:)/.test(info.image_url) ? info.image_url : undefined;
    }
  }

  async function load(appId: string) {
    const admin = host(appId)?.admin;
    if (!admin) return;
    const ops = adminUserOps(admin);
    try {
      const [info, users, rows] = await Promise.all([
        admin.dispatchOrThrow("server_info").then(data => serverInfoSchema.parse(data ?? {})),
        ops.listUsers(),
        ops.listKnocks(),
      ]);
      const icon = await readIcon(admin, info);
      const live = users.filter((user: AdminUserSummary) => user.deleted_at == null);
      const userIds = new Map<string, string>();
      const members = live.map((user): AppMemberView => {
        const id = user.haruspex_user_id ?? user.id;
        userIds.set(id, user.id);
        return { person: person(appId, { id, username: user.username }), role: appRole(user.role) };
      });
      const knocks = rows.filter(row => row.status === "pending").map(row => ({
        id: row.id,
        person: person(appId, { id: row.node_id, username: row.username }),
        ...row.message.trim() ? { message: row.message } : {},
        receivedAt: row.created_at * 1000,
        row,
      }));
      update(appId, state => ({
        ...state,
        admin: {
          ...info.name ? { name: info.name } : {},
          ...info.description ? { description: info.description } : {},
          ...icon ? { icon } : {},
          members, knocks, userIds,
        },
      }));
    } catch (error) {
      fail(appId, "load", error);
    }
  }

  async function refresh(appId?: string) {
    const ids = appId ? [appId] : hosts().filter(entry => entry.admin).map(entry => entry.id);
    await Promise.all(ids.map(load));
  }

  const view = (entry: AppHost): AppView => {
    const state = states()[entry.id] ?? {};
    const error = state.error ? { error: state.error } : {};
    if (!entry.admin) {
      return {
        id: entry.id, name: entry.name, icon: entry.icon, description: entry.description,
        ...(entry.shareUrls ? { shareUrls: entry.shareUrls } : {}),
        ...(entry.deepLinks ? { deepLinks: entry.deepLinks } : {}),
        access: state.pending && (entry.access ?? "none") === "none" ? "pending" : entry.access ?? "none",
        ...error,
      };
    }
    const admin = state.admin ?? {};
    return {
      id: entry.id,
      name: admin.name ?? entry.name,
      icon: admin.icon ?? entry.icon,
      description: admin.description ?? entry.description,
      ...(entry.shareUrls ? { shareUrls: entry.shareUrls } : {}),
      ...(entry.deepLinks ? { deepLinks: entry.deepLinks } : {}),
      access: "admin",
      members: admin.members ?? [],
      knocks: (admin.knocks ?? []).filter(knock => !state.ignored?.has(knock.id))
        .map(({ row: _row, ...knock }) => knock),
      ...error,
    };
  };

  const decide = (appId: string, knockId: string, decision: AppKnockDecision, role?: AppRole) => {
    const knock = states()[appId]?.admin?.knocks?.find(entry => entry.id === knockId);
    if (!knock) return;
    // ignoring leaves the request unanswered on the app; it is only hidden here.
    if (decision === "ignore") {
      update(appId, state => ({ ...state, ignored: new Set([...state.ignored ?? [], knockId]) }));
      return;
    }
    void run(appId, decision, admin => decision === "approve"
      ? admin.dispatchOrThrow("knocks_accept", {
        knock_id: knock.row.id, role: role ?? options.approveRole ?? "member", username: knock.row.username, user_id: null,
      })
      : admin.dispatchOrThrow("knocks_reject", { knock_id: knock.row.id }));
  };

  const knock = (appId: string, request: { username: string; message: string }) => {
    const target = host(appId)?.knock;
    if (!target) return;
    void (async () => {
      try {
        await sendKnock(target.store, target.transport, target.nodeId, {
          knockId: options.knockId?.() ?? crypto.randomUUID(),
          scope: target.scope ?? { kind: "account", requestedUsername: request.username },
          ...request.message.trim() ? { message: request.message.trim() } : {},
          requesterName: request.username,
        });
        update(appId, ({ error: _error, ...state }) => ({ ...state, pending: true }));
      } catch (error) {
        fail(appId, "knock", error);
      }
    })();
  };

  const updateDetails = (appId: string, patch: AppDetailsPatch) => void run(appId, "update", async admin => {
    await admin.dispatchOrThrow("server_update_info", { name: patch.name, description: patch.description });
    if (typeof patch.icon === "string") await admin.dispatchOrThrow("server_update_image", { data: patch.icon, filename: "icon" });
  });

  const userId = (appId: string, personId: string) => states()[appId]?.admin?.userIds?.get(personId);

  const directory: AppHostDirectory = {
    get apps() { return hosts().map(view); },
    usedBy: options.usedBy,
    onKnock: knock,
    onKnockDecision: decide,
    onUpdate: updateDetails,
    onMemberRole: (appId, personId, role) => {
      const id = userId(appId, personId);
      if (id) void run(appId, "role", admin => adminUserOps(admin).updateRole(id, role));
    },
    onRemoveMember: (appId, personId) => {
      const id = userId(appId, personId);
      if (id) void run(appId, "remove", admin => adminUserOps(admin).deleteUser(id));
    },
    // an app host can replace its icon but has no command to clear it.
    canClearIcon: false,
    refresh,
  };
  void refresh();
  return directory;
}
