import { createSignal, onMount, Show } from "solid-js";
import type { UiTranslator } from "../../../i18n/index.js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import { useT } from "../i18n/context.jsx";
import { Screen, Sheet } from "../patterns/screen/index.jsx";
import { FriendPicker } from "../people/friend-picker.jsx";
import { Button, SegmentedControl, Stack, Text } from "../primitives/index.js";
import { PeerKeyDisplay } from "../shared/peer-key-display.jsx";
import type { AppInviteDraft, AppInviteView } from "./app-directory.js";

const EXPIRES = [["day", 1], ["week", 7], ["month", 30], ["never", undefined]] as const;
const USES = [1, 5, 25, undefined] as const;
const NAMED_ROLES = ["viewer", "member", "admin", "owner"] as const;

/** haruspex's own role names are translated; an app's own role names are shown as the app wrote them. */
export const roleLabel = (t: UiTranslator, role: string) =>
  (NAMED_ROLES as readonly string[]).includes(role) ? t(`groups-role-${role as typeof NAMED_ROLES[number]}`) : role;

export interface AppInviteSheetProps {
  app: string;
  /** the roles this invite may grant, least privileged first (see `inviteRoles`); the first is the default. */
  roles: readonly string[];
  /** an existing invite opens straight to sharing it. */
  invite?: AppInviteView;
  onCreate: (draft: AppInviteDraft) => Promise<AppInviteView | undefined>;
  /** offered while sharing an existing open invite. */
  onRevoke?: (inviteId: string) => void;
  /** friends who can receive the invite in their inbox; "send to a friend" shows only with both. */
  friends?: readonly FriendView[];
  onSend?: (inviteId: string, friendId: string) => Promise<boolean>;
  onClose: () => void;
}

/** make an invite to an app (role, expiry, uses), then share it by link, copy, QR or a friend's inbox. */
export function AppInviteSheet(props: AppInviteSheetProps) {
  const t = useT();
  const [role, setRole] = createSignal(props.roles[0] ?? "member");
  const [expires, setExpires] = createSignal("week");
  const [uses, setUses] = createSignal("1");
  const [saving, setSaving] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [picking, setPicking] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [sent, setSent] = createSignal<string>();
  // read once: the sheet opens either on an existing invite or on the form.
  const [ready, setReady] = createSignal(props.invite);
  let first: HTMLElement | undefined;
  onMount(() => first?.querySelector<HTMLElement>("input, button")?.focus({ preventScroll: true }));

  const create = async () => {
    setSaving(true);
    setFailed(false);
    const days = EXPIRES.find(([key]) => key === expires())?.[1];
    const max = uses() === "any" ? undefined : Number(uses());
    try {
      const invite = await props.onCreate({ role: role(), ...days ? { expiresInDays: days } : {}, ...max ? { maxUses: max } : {} });
      if (invite) setReady(invite);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const send = async (invite: AppInviteView, friend: FriendView) => {
    setSending(true);
    setFailed(false);
    try {
      if (await props.onSend?.(invite.id, friend.person.id)) {
        setSent(friend.person.name);
        setPicking(false);
      } else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  };

  return <Show when={ready()} fallback={
    <Sheet class="hx-app-invite" title={t("apps-invite-title", { app: props.app })} cancelLabel={t("apps-edit-cancel")}
      submitLabel={t("apps-invite-create")} submitting={saving()} onBack={props.onClose} onCancel={props.onClose} onSubmit={() => void create()}>
      <Stack gap="md" ref={element => { first = element; }}>
        <Show when={props.roles.length > 1}>
          <SegmentedControl label={t("apps-invite-role")} value={role()} onChange={setRole}
            options={props.roles.map(value => ({ value, label: roleLabel(t, value) }))} />
        </Show>
        <SegmentedControl label={t("apps-invite-expires")} value={expires()} onChange={setExpires}
          options={EXPIRES.map(([key]) => ({ value: key, label: t(`apps-invite-expires-${key}`) }))} />
        <SegmentedControl label={t("apps-invite-uses")} value={uses()} onChange={setUses}
          options={USES.map(count => count ? { value: String(count), label: t("apps-invite-uses-count", { count }) }
            : { value: "any", label: t("apps-invite-uses-unlimited") })} />
        <Show when={failed()}><p role="alert" class="hx-app-detail__error">{t("apps-invite-failed")}</p></Show>
      </Stack>
    </Sheet>
  }>{invite => (
    <Screen class="hx-app-invite" title={t("apps-invite-ready")} onBack={props.onClose} backLabel={t("apps-back")}
      stickyBottom={<footer data-sheet-footer><div class="hx-actions">
        <Show when={props.invite && props.onRevoke}>{revoke => (
          <Button variant="danger" onClick={() => { revoke()(invite().id); props.onClose(); }}>{t("apps-invite-revoke")}</Button>
        )}</Show>
        <Button variant="primary" onClick={props.onClose}>{t("apps-invite-done")}</Button>
      </div></footer>}>
      <Stack gap="md">
        <Text as="p">{t("apps-invite-ready-detail", { app: props.app, role: roleLabel(t, invite().role) })}</Text>
        <PeerKeyDisplay value={invite().link} kind="invite" inlineQr />
        <Show when={props.onSend && props.friends}>{friends => (
          <Show when={picking()} fallback={
            <Button variant="secondary" class="hx-app-invite__send" onClick={() => { setSent(undefined); setPicking(true); }}>{t("apps-invite-send")}</Button>
          }>
            <FriendPicker friends={friends()} busy={sending()} onPick={friend => void send(invite(), friend)} />
          </Show>
        )}</Show>
        <p role="status" class="hx-app-detail__status">{sent() ? t("apps-invite-sent", { name: sent()! }) : ""}</p>
        <Show when={failed()}><p role="alert" class="hx-app-detail__error">{t("apps-invite-send-failed")}</p></Show>
      </Stack>
    </Screen>
  )}</Show>;
}
