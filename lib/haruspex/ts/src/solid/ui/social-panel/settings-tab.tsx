import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show, untrack, useContext, type ComponentProps, type JSX } from "solid-js";
import { logger } from "../../../log.js";
import type { Peer, PeerDeviceLink, PeerResult, PeerSnapshot, SettingsPatch } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import { deviceViews } from "../../../panel/view-models/devices.js";
import { privacySettingsView } from "../../../panel/view-models/settings.js";
import { AppConsent, ConnectedApps } from "../consent/app-consent.jsx";
import { DeviceLink } from "../devices/device-link.jsx";
import { RestoredLines, RestoreLanding } from "../first-run/first-run.jsx";
import { SecurityDevicesSection } from "../devices/security-devices.jsx";
import { useNow, useT } from "../i18n/context.jsx";
import { BackButton } from "../primitives/index.js";
import { Loading } from "../primitives/loading/index.jsx";
import { BlockedPeople } from "../policy/audience-policy.jsx";
import { createHostBack, HostBackProvider, useHostBack } from "../shared/host-back.jsx";
import { SettingsHub, type SettingsHubProps, type SettingsHubScreen } from "../settings/hub/settings-hub.jsx";
import { StorageSettings } from "../settings/storage/storage-settings.jsx";
import { WorkspaceDetail, WorkspaceLayout } from "./workspace-layout.jsx";

const log = logger("solid.social.settings");

export function SettingsTab(props: {
  view: Pick<PeerSnapshot, "settings" | "self" | "devices" | "access" | "blocked">;
  panel: Pick<SettingsHubProps, "onLinkDevice" | "security" | "notifications"> & {
    devices?: JSX.Element;
    apps?: ComponentProps<typeof ConnectedApps>;
    peer: Peer | RemotePeer;
  };
  run: (command: () => Promise<PeerResult>) => Promise<boolean>;
  profile: (options?: { statusRequest?: () => number }) => JSX.Element;
  danger?: SettingsHubProps["danger"];
  backup?: SettingsHubProps["backup"];
  update: (patch: SettingsPatch) => void;
}) {
  const [screen, setScreen] = createSignal<SettingsHubScreen | null>(null);
  // after a restore the devices list opens first, with what came back, until the person moves on.
  const [landing, setLanding] = createSignal(useContext(RestoreLanding));
  const [section, setSection] = createSignal<string | undefined>(landing() && "devices");
  const [statusRequest, setStatusRequest] = createSignal(0);
  const t = useT();
  const now = useNow();
  const layout = useContext(WorkspaceLayout);
  const peer = props.panel.peer;
  const [eraseAction, setEraseAction] = createSignal<"eraseDevice" | "destroyIdentity">();
  const [typed, setTyped] = createSignal("");
  const [erasing, setErasing] = createSignal(false);
  const [erased, setErased] = createSignal(false);
  const currentStatus = () => props.view.devices?.entries.find(entry => entry.isCurrent)?.status;
  const refusedRecovery = () => ["already_used", "no_longer_works"].includes(props.view.devices?.recovery ?? "");
  const localOnly = () => props.view.devices?.retired || currentStatus() === "removed" || refusedRecovery();
  const confirmationWord = () => t(eraseAction() === "eraseDevice" ? "settings-danger-erase-word" : "settings-danger-destroy-word");
  const selectErase = (action?: ReturnType<typeof eraseAction>) => {
    setTyped("");
    setEraseAction(action);
  };
  const runErase = async (action: "wipeLocal" | NonNullable<ReturnType<typeof eraseAction>>) => {
    if (erasing() || erased()) return;
    setErasing(true);
    try {
      setErased(await props.run(async () => {
        const result = await peer.devices[action]();
        return result.ok ? (result.value.wiped ? { ok: true } : { ok: false, reason: "failed", detail: "this device's data was not erased" }) : result;
      }));
    } finally {
      setErasing(false);
      selectErase();
    }
  };
  const danger: NonNullable<SettingsHubProps["danger"]> = {
    get confirmOpen() { return eraseAction() !== undefined; },
    get typed() { return typed(); },
    get confirmationWord() { return confirmationWord(); },
    get consequences() { return eraseAction() === "eraseDevice" ? [t("settings-danger-erase-detail")]
      : [t("settings-danger-destroy-devices"), t("settings-danger-erase-detail")]; },
    get destroying() { return erasing(); },
    get erased() { return erased(); },
    get eraseDevice() { return eraseAction() === "eraseDevice"; },
    get onRequestErase() { return props.view.devices?.entries.some(entry => !entry.isCurrent && entry.status === "active")
      ? () => selectErase("eraseDevice") : undefined; },
    get onWipeLocal() { return localOnly() ? () => { void runErase("wipeLocal"); } : undefined; },
    onRequestDestroy: () => selectErase("destroyIdentity"),
    onTypedChange: setTyped,
    onConfirmDestroy: () => {
      const action = eraseAction();
      if (action && typed() === confirmationWord()) void runErase(action);
    },
    onCancel: () => selectErase(),
  };
  const dangerProps = () => props.danger ?? (peer.capabilities().has("wipe") &&
    peer.capabilities().has("deviceOps") && (erased() || erasing() || localOnly() || currentStatus() === "active") ? danger : undefined);
  const consent = peer.apps && "revoke" in peer.apps ? peer.apps : undefined;
  const [registrations] = createResource(
    () => consent && section() === "apps" && props.view.access,
    async () => {
      try {
        return await peer.apps.list();
      } catch {
        log.error("apps-load", "registered apps failed");
        return { ok: false as const, reason: "failed" as const, detail: "registered app load failed" };
      }
    },
  );
  const [activities, { refetch: refreshActivities }] = createResource(
    () => consent && section() === "apps" ? (props.view.access?.appGrants ?? [])
      .filter(grant => grant.deleted_at === null && (grant.expires_at === null || grant.expires_at > now()))
      .map(grant => grant.app).join("\n") : undefined,
    async (apps) => {
      try {
        const values = await Promise.all(apps.split("\n").filter(Boolean).map(async app => {
          const result = await consent!.getActivity(app);
          if (!result.ok) throw new Error(result.detail);
          return [app, result.value] as const;
        }));
        return Object.fromEntries(values);
      } catch (error) {
        log.error("app-activity", "app activity failed");
        throw error;
      }
    },
  );
  const connectedApps = () => (props.view.access?.appGrants ?? [])
    .filter(grant => grant.deleted_at === null && (grant.expires_at === null || grant.expires_at > now()))
    .map(grant => {
      const registered = registrations();
      const app = registered?.ok ? registered.value.find(item => item.id === grant.app) : undefined;
      return {
        id: grant.app, app: app?.name ?? grant.app, description: app?.description, icon: app?.icon,
        read: grant.scopes.filter(item => item.verb === "read").map(({ scope }) => scope.kind === "ext_namespace" ? scope.namespace : scope.name),
        write: grant.scopes.filter(item => item.verb === "write").map(({ scope }) => scope.kind === "ext_namespace" ? scope.namespace : scope.name),
        expires: grant.expires_at === null ? t("consent-never") : new Date(grant.expires_at).toJSON() ?? String(grant.expires_at),
        activity: activities()?.[grant.app],
      };
    });
  const appCommand = (command: () => ReturnType<NonNullable<typeof consent>["revoke"]>) => {
    void props.run(async () => {
      const result = await command();
      return result.ok ? result : { ok: false, reason: "failed", detail: result.detail };
    });
  };
  const changeActivity = (app: string, enabled: boolean) => appCommand(async () => {
    const result = await consent!.setActivity(app, enabled);
    if (result.ok) refreshActivities();
    return result;
  });
  const privacy = createMemo(() => privacySettingsView(props.view.settings, props.update));
  const storage = "storage" in peer ? peer.storage : undefined;
  // read afresh each time the section opens; the report never offers deletion.
  const [storageReport] = createResource(() => section() === "storage" && storage, source => source.report());
  const reach = () => {
    const value = privacy().reachability.value;
    return value === "open" ? "everyone" : value;
  };
  let hub: HTMLDivElement | undefined;
  let backButton: HTMLButtonElement | undefined;
  // nested screens (an app or a device) hand their own back step to this one button.
  const { step, registry } = createHostBack();
  const sections = [
    { id: "profile", label: "profile-view-title", content: () => props.profile({ statusRequest }), enabled: () => true },
    // a host's own security section takes the hub's row instead of this one.
    { id: "devices", label: "settings-hub-security", content: () => props.panel.devices ?? <PeerDevices view={props.view.devices} peer={peer} run={props.run} backup={props.backup} />,
      enabled: () => !props.panel.security && (!!props.panel.devices || !!props.view.devices?.entries.length && peer.capabilities().has("deviceOps") && peer.capabilities().has("deviceLink")) },
    { id: "apps", label: "consent-connected-apps", content: () => props.panel.apps ? <ConnectedApps {...props.panel.apps} /> : <>
      <Show when={registrations()?.ok === false}><p role="alert">{t("panel-load-failed")}</p></Show>
      <Show when={activities.error}><p role="alert">{t("panel-load-failed")}</p></Show>
      <Show when={registrations.loading}><Loading variant="skeleton" /></Show>
      <Show when={registrations()?.ok}>
        <For each={props.view.access?.consent}>{request => <AppConsent request={{ ...request, expires: request.expires || t("consent-never") }}
          onDecision={decision => appCommand(() => decision === "declined" ? consent!.decline(request.id)
            : consent!.grant(request.id, { access: decision === "read-only" ? "read-only" : "full" }))} />}</For>
        <ConnectedApps apps={connectedApps()} onRevoke={id => appCommand(() => consent!.revoke(id))}
            onActivity={consent ? changeActivity : undefined} />
      </Show>
    </>, enabled: () => !!props.panel.apps || !!consent && !!props.view.access },
    { id: "storage", label: "storage-title", content: () => <>
      <Show when={storageReport.loading}><Loading variant="skeleton" /></Show>
      <Show when={!storageReport.loading && storageReport()} keyed>{result => result.ok
        ? <StorageSettings report={result.value} />
        : <p role="alert">{t("panel-load-failed")}</p>}</Show>
    </>, enabled: () => !!storage },
  ] as const;
  const active = () => sections.find(tab => tab.id === section() && tab.enabled());
  const open = (id: string) => {
    layout?.activate?.();
    setScreen(null);
    setStatusRequest(0);
    setLanding(undefined);
    setSection(id);
    backButton?.focus();
  };
  // the workspace footer opens the profile, or its status editor, from outside this list.
  createEffect(() => {
    const request = layout?.profileRequest?.();
    if (!request) return;
    untrack(() => {
      setScreen(null);
      setSection("profile");
      setStatusRequest(count => request.status ? count + 1 : 0);
      layout?.onProfileRequestHandled?.();
    });
  });
  const back = () => {
    const nested = step();
    if (nested) {
      nested.run();
      return;
    }
    const previous = section();
    setStatusRequest(0);
    setLanding(undefined);
    setSection(undefined);
    queueMicrotask(() => hub?.querySelector<HTMLButtonElement>(`[data-tour="settings-${previous}"]`)?.focus());
  };
  return (
    <>
    <Show when={layout?.wide() || !active()}>
      <div ref={element => { hub = element; }}>
        <SettingsHub
          leadRows={[{ id: "profile", label: t("profile-view-title"), value: props.view.self.name, onOpen: () => open("profile") }]}
          accountRows={sections.filter(item => item.id !== "profile" && item.enabled())
            .map(item => ({ id: item.id, label: t(item.label), onOpen: () => open(item.id) }))}
          screen={screen()}
          onScreenChange={value => {
            if (value !== "erase" && !erasing()) selectErase();
            if (value) {
              layout?.activate?.();
              setSection(undefined);
            }
            setScreen(value);
          }}
          reachability={{
            ...privacy().reachability,
            value: reach(),
            onChange: value => privacy().reachability.onChange(value === "everyone" ? "open" : value),
          }}
          presence={privacy().presence}
          onLinkDevice={props.panel.onLinkDevice}
          requests={privacy().requests}
          security={props.panel.security}
          backup={props.backup}
          danger={dangerProps()}
          notifications={props.panel.notifications}
        />
        <Show when={!screen() && !active() && props.view.blocked?.length}>
          <BlockedPeople blocked={props.view.blocked} onUnblock={id => { void props.run(() => peer.unblock(id)); }} />
        </Show>
      </div>
    </Show>
    <Show when={active()} keyed>{item => <WorkspaceDetail><div data-back-layout="host">
      <BackButton ref={element => { backButton = element; }} label={step()?.label ?? t("settings-hub-back")} onClick={back} />
      <HostBackProvider value={registry}>
        {/* the devices section has no heading of its own, so it sits beside the back button like a hub screen's. */}
        <Show when={item.id === "devices"} fallback={item.content()}><div class="hx-flow"><h2>{t(item.label)}</h2><Show when={landing()}>{landed => <RestoredLines history={landed().history} />}</Show>{item.content()}</div></Show>
      </HostBackProvider>
    </div></WorkspaceDetail>}</Show>
    </>
  );
}

const platformIcons = { web: "laptop", desktop: "desktop", android: "phone", ios: "phone", server: "desktop", other: undefined } as const;

function PeerDevices(props: {
  view: PeerSnapshot["devices"];
  peer: Peer | RemotePeer;
  run: (command: () => Promise<PeerResult>) => Promise<boolean>;
  backup?: SettingsHubProps["backup"];
}) {
  const t = useT();
  const [linking, setLinking] = createSignal(false);
  const [offer, setOffer] = createSignal("");
  const [link, setLink] = createSignal<PeerDeviceLink>();
  const [revision, setRevision] = createSignal(0);
  const [starting, setStarting] = createSignal(false);
  let disposed = false;
  let attempt = 0;
  const reset = () => {
    attempt++;
    link()?.cancel();
    setLink(undefined);
    setStarting(false);
    setLinking(false);
  };
  useHostBack(linking, () => ({ label: t("devices-back"), run: reset }));
  createEffect(() => {
    const current = link();
    if (current) onCleanup(current.subscribe(() => setRevision(value => value + 1)));
  });
  onCleanup(() => { disposed = true; link()?.cancel(); });
  const state = () => { revision(); return link()?.state(); };
  createEffect(() => {
    const current = state();
    if (current?.phase === "failed") log.error("device-link", "device link failed");
  });
  const start = () => {
    const currentAttempt = ++attempt;
    setStarting(true);
    void props.run(async () => {
      const result = await props.peer.devices.linkNewDevice(offer().trim());
      if (!result.ok) return result;
      if (disposed || currentAttempt !== attempt) result.value.cancel();
      else setLink(result.value);
      return { ok: true };
    }).finally(() => { if (currentAttempt === attempt) setStarting(false); });
  };
  const list = () => deviceViews(props.view).list;
  const item = (device: ReturnType<typeof list>["devices"][number]) => ({
    ...device, current: device.id === list().currentId,
    waiting: device.id === list().currentId && list().recovery === "waiting",
    icon: device.icon ?? (device.platform ? platformIcons[device.platform] : undefined),
  });
  const refused = () => {
    const recovery = list().recovery;
    return recovery === "already_used" || recovery === "no_longer_works" ? recovery : undefined;
  };
  const [recovery, { refetch }] = createResource(() => props.backup && props.view && { backup: props.backup }, async ({ backup }) => {
    try {
      const result = await backup.recoveryCode();
      return result.ok && result.value.state === "armed" ? { backup, addedAt: result.value.addedAt } : undefined;
    } catch {
      return undefined;
    }
  });
  return <Show when={linking()} fallback={<SecurityDevicesSection devices={list().devices.map(item)} removed={list().removedDevices?.map(item)}
    refused={refused()}
    recovery={recovery() && {
      addedAt: recovery()!.addedAt,
      onRemove: () => void props.run(async () => {
        const result = await recovery()!.backup.revokeRecoveryCode();
        void refetch();
        return result.ok ? { ok: true } : { ok: false, reason: "failed", detail: result.detail };
      }),
    }}
    onLinkDevice={() => setLinking(true)}
    onEdit={(id, { name, icon }) => void props.run(() => props.peer.devices.editDeviceAppearance(id, { label: name, icon }))}
    onRemove={id => {
      const device = props.view.entries.find(entry => entry.key === id);
      void props.run(() => device ? props.peer.devices.removeDevice(device.key)
        : Promise.resolve({ ok: false, reason: "failed", detail: "device no longer exists" }));
    }} />}>
    <Show when={link()} fallback={<form class="hx-flow" onSubmit={event => { event.preventDefault(); start(); }}>
      <label>{t("devices-link-offer")} <input required value={offer()} onInput={event => setOffer(event.currentTarget.value)} /></label>
      <button type="submit" class="hx-button hx-button--primary" disabled={starting()}>{t("devices-link-device")}</button>
    </form>}>
      <Show when={state()?.phase === "comparing_code" && state()?.local === undefined && link()?.words()} fallback={
        <Show when={state()?.phase === "done" || state()?.phase === "failed"} fallback={<p role="status">{t("devices-link-waiting")}</p>}>
          <DeviceLink model={state()?.phase === "done" ? { status: "approved" } : { status: "failed", detail: t("panel-command-failed") }}
            onRetry={reset} />
        </Show>
      }>{words => <DeviceLink model={{ status: "compare", words: words() }} onRetry={reset}
        onConfirm={accepted => link()?.confirm(accepted)} />}</Show>
    </Show>
  </Show>;
}
