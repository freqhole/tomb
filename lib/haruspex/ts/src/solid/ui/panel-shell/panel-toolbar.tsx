import { createMemo, createSignal, Show, type JSX } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { DEFAULT_SOCIAL_LIMITS } from "../../../social/core/limits.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { avatarColor } from "../people/avatar-accent.js";
import { avatarPicture } from "../people/avatar-picture.js";
import { AvatarWithStatus } from "../presentation/index.js";
import { BadgeCount } from "../primitives/badge-count/index.jsx";
import { Comet } from "../primitives/comet/index.jsx";

export type PanelConnection = "online" | "connecting" | "offline";

export interface PanelToolbarClasses {
  root?: string;
  button?: string;
  badge?: string;
  avatar?: string;
  presence?: string;
  extra?: string;
}

export interface PanelToolbarProps {
  /** absent while the profile loads: an empty avatar with the comet ring, before any data settles. */
  me?: PersonView;
  presence: PanelConnection;
  requestCount: number;
  /** when supplied, replaces the legacy requests-only badge. */
  notificationCount?: number;
  badgeMax?: number;
  open?: boolean;
  onToggle?: () => void;
  ariaControls?: string;
  /** replaces the trigger's accessible name, for hosts where it opens something other than the panel. */
  label?: string;
  // host-supplied controls drawn before the avatar; nothing by default
  extra?: JSX.Element;
  class?: string;
  classes?: PanelToolbarClasses;
}

export function PanelToolbar(props: PanelToolbarProps) {
  const t = useT();
  const [failedPicture, setFailedPicture] = createSignal<string>();
  const me = (): Partial<PersonView> & Pick<PersonView, "name" | "initials"> => props.me ?? { name: "", initials: "" };
  const color = createMemo(() => avatarColor(me()));
  const picture = createMemo(() => avatarPicture(me()));
  const visiblePicture = () => picture() !== failedPicture() ? picture() : undefined;
  const badgeMax = () => props.badgeMax ?? DEFAULT_SOCIAL_LIMITS.notificationDisplay;
  const badge = () => props.requestCount > badgeMax() ? `${badgeMax()}+` : String(props.requestCount);
  const statusName = () => props.presence === "connecting"
    ? t("panel-status-connecting")
    : props.presence === "offline"
      ? t("panel-status-offline")
      : t("panel-status-online");
  const notificationLabel = () => t("panel-alert-count", { count: props.notificationCount ?? 0 });
  const triggerLabel = () => {
    if (!props.me) return t("panel-status-connecting");
    const status = t("panel-toolbar-toggle-status", { name: props.me.name, status: statusName() });
    if (props.notificationCount !== undefined) {
      if (props.notificationCount <= 0) return status;
      const capped = props.notificationCount > badgeMax()
        ? `${t("primitives-count-capped", { max: badgeMax() })}; ` : "";
      return `${status}; ${capped}${notificationLabel()}`;
    }
    return props.requestCount > 0
      ? `${status}; ${t("panel-toolbar-requests-count", { count: String(props.requestCount) })}`
      : status;
  };
  const avatar = () => (
    // the comet turns while loading or connecting, in the avatar's accent or tone once known.
    <Comet name="panel-trigger" active={!props.me || props.presence === "connecting"}
      color={color().style["--hx-avatar-accent"] ?? (color().class && `var(--${color().class!.replace("--", "-")})`)}>
      <AvatarWithStatus presence={props.presence} announce={false} classes={{ dot: joinClasses("hx-panel-toolbar__presence", props.classes?.presence) }}>
        <span class={joinClasses("hx-avatar", color().class, "hx-panel-toolbar__avatar", props.classes?.avatar)}
          aria-hidden="true" data-glyph={visiblePicture() ? undefined : me().initials} style={color().style}>
          <Show keyed when={visiblePicture()}>{src => <img src={src} alt="" onError={() => setFailedPicture(src)} />}</Show>
        </span>
      </AvatarWithStatus>
    </Comet>
  );

  return (
    <div class={joinClasses("hx-panel-toolbar", props.classes?.root, props.class)}>
      <Show when={props.extra}>
        <div class={joinClasses("hx-panel-toolbar__extra", props.classes?.extra)}>{props.extra}</div>
      </Show>
      <button
        type="button"
        data-tour={props.me ? "panel-trigger" : undefined}
        class={joinClasses("hx-panel-toolbar__button", "hx-panel-toolbar__profile", props.classes?.button)}
        aria-label={props.label ?? triggerLabel()}
        aria-busy={props.me ? undefined : true}
        aria-expanded={props.open === undefined ? undefined : props.open}
        aria-controls={props.ariaControls}
        onClick={() => props.onToggle?.()}
      >
        <Show when={props.notificationCount !== undefined} fallback={avatar()}>
          <BadgeCount count={props.notificationCount ?? 0} max={badgeMax()} label={notificationLabel()} offset="slight">{avatar()}</BadgeCount>
        </Show>
        <Show when={props.notificationCount === undefined && props.requestCount > 0}>
          <span class={joinClasses("hx-panel-toolbar__badge", props.classes?.badge)} aria-hidden="true" data-glyph={badge()} />
        </Show>
      </button>
    </div>
  );
}
