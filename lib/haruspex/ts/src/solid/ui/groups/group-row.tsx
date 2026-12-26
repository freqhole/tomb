import { newestActivity, type PeopleRowMetadata, type PeopleRowPresentation } from "../friends/people-rows.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import type { MenuAction } from "../patterns/menu/index.jsx";
import { Row } from "../patterns/row/index.jsx";
import { Icon, Pill } from "../primitives/index.js";
import { HxPresentationCard } from "../presentation/index.js";
import type { GroupListItem } from "./group-access.jsx";

export type PanelGroup = { group: GroupListItem & { description?: string }; owned: boolean };

const created = ({ group }: PanelGroup) =>
  typeof group.createdAt === "string" ? Date.parse(group.createdAt) || 0 : group.createdAt ?? 0;

export function matchingGroups(groups: readonly PanelGroup[], needle: string, presentation?: PeopleRowPresentation) {
  return groups.filter(({ group }) => !needle ||
    [group.name, group.description, group.bio].some(text => text?.toLocaleLowerCase().includes(needle)))
    .sort((a, b) => newestActivity(presentation?.activity("group", a.group.id),
      presentation?.activity("group", b.group.id)) || created(b) - created(a));
}

export function GroupRow(props: PanelGroup & {
  selected?: boolean; onOpen: (id: string) => void; metadata?: PeopleRowMetadata; menu?: readonly MenuAction[]; unavailable?: string;
}) {
  const t = useT();
  const date = useDateFormatter();
  const when = () => props.group.createdAt == null ? "" : date(props.group.createdAt);
  return <Row class="hx-people-row hx-people-row--group" tabIndex={-1} selected={props.selected} disabled={!!props.unavailable}
    actions={{ primary: () => props.onOpen(props.group.id), menu: props.menu }}
    leading={<HxPresentationCard card={props.group} avatarOnly class="hx-people-row__avatar" />}
    title={<strong class="hx-people-row__name">{props.group.name}</strong>}
    subtitle={props.unavailable || props.metadata?.preview || props.group.description || props.group.bio}
    meta={props.metadata?.time ?? (when() ? t("groups-created-on", { when: when() }) : undefined)}
    trailing={<span class="hx-people-row__trail">
      {props.owned && <Pill>{t("groups-role-owner")}</Pill>}
      {props.metadata?.badge}
      {!props.unavailable && <Icon name="chevron-right" />}
    </span>} />;
}
