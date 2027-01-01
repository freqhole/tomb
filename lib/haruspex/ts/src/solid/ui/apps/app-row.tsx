import { For } from "solid-js";
import { APP_DESCRIPTION_MAX_CHARS, APP_ICON_MAX_CHARS } from "../../../panel/view-models/consent.js";
import { useT } from "../i18n/context.jsx";
import { Row } from "../patterns/row/index.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { Icon } from "../primitives/index.js";

/** an app as a profile shows it; shared marks one the viewer uses too. */
export interface AppRowView {
  /** the app's name. */
  app: string;
  /** the directory id, when the host knows the app. */
  id?: string;
  icon?: string;
  description?: string;
  shared?: boolean;
  authority?: string;
  access?: "member" | "pending" | "waiting";
}

export const appDescription = (description: string | undefined) => {
  const chars = Array.from(description ?? "");
  return chars.length > APP_DESCRIPTION_MAX_CHARS ? `${chars.slice(0, APP_DESCRIPTION_MAX_CHARS - 1).join("").trimEnd()}…` : chars.join("");
};

export const appCard = (app: { name: string; icon?: string; description?: string }) => ({
  name: app.name,
  ...(app.icon && app.icon.length <= APP_ICON_MAX_CHARS ? { picture: app.icon } : {}),
  ...(app.description ? { bio: appDescription(app.description) } : {}),
});

const accessLabels = { member: "apps-row-joined", pending: "requests-status-pending", waiting: "apps-row-waiting" } as const;

export function AppRow(props: { app: AppRowView; onOpen?: () => void; selected?: boolean }) {
  const t = useT();
  return (
    <Row class="hx-app-row" label={props.app.authority
      ? t("apps-open-owned", { app: props.app.app, name: props.app.authority })
      : t("apps-open", { app: props.app.app })} triggerTitle={props.app.app}
      leading={<HxPresentationCard card={appCard({ name: props.app.app, icon: props.app.icon })} avatarOnly class="hx-app-row__avatar" />}
      title={<span class="hx-app-row__name">{props.app.app}</span>}
      subtitle={props.app.authority
        ? <span class="hx-app-row__detail">{t("apps-authority", { name: props.app.authority })}</span>
        : props.app.description
        ? <span class="hx-app-row__detail" title={props.app.description}>{appDescription(props.app.description)}</span>
        : undefined}
      detail={props.app.access ? <span class={props.app.access === "waiting" ? "hx-app-row__waiting" : undefined}>{t(accessLabels[props.app.access])}</span>
        : props.app.shared ? <span class="hx-app-row__shared">{t("friends-detail-app-shared")}</span> : undefined}
      trailing={props.onOpen ? <Icon name="chevron-right" /> : undefined}
      selected={props.selected} disabled={!props.onOpen}
      actions={{ primary: () => props.onOpen?.() }} />
  );
}

/** the app rows on a profile, apps both people use first. */
export function AppRows(props: { apps: readonly AppRowView[]; label: string; onOpen?: (app: AppRowView) => void; selected?: string }) {
  const sorted = () => [...props.apps].sort((a, b) => Number(Boolean(b.shared)) - Number(Boolean(a.shared)));
  return (
    <ul class="hx-app-rows" aria-label={props.label}>
      <For each={sorted()}>{app => (
        <li class="hx-app-rows__item" data-app={app.id ?? app.app}>
          <AppRow app={app} selected={props.selected === (app.id ?? app.app)}
            onOpen={props.onOpen ? () => props.onOpen?.(app) : undefined} />
        </li>
      )}</For>
    </ul>
  );
}
