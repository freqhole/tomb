import { createContext, useContext, type ComponentProps, type JSX } from "solid-js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import type { PeerGroupsSnapshot } from "../../../peer/groups.js";
import { useT } from "../i18n/context.jsx";
import { PersonRef, PersonRefCard } from "../patterns/person-ref/index.jsx";
import { HxPresentationCard } from "../presentation/index.js";

export const PersonProfiles = createContext<{
  friend(id: string): FriendView | undefined;
  groups(id: string): readonly string[] | undefined;
  open(id: string): void;
}>();

export function sharedGroupNames(snapshot?: PeerGroupsSnapshot) {
  const names = new Map<string, Set<string>>();
  const add = (id: string, name: string) => {
    if (!name) return;
    if (!names.has(id)) names.set(id, new Set());
    names.get(id)?.add(name);
  };
  for (const group of snapshot?.owned ?? []) {
    for (const member of group.members) add(member.person.id, group.name);
  }
  for (const group of snapshot?.memberOf ?? []) add(group.owner.id, group.name);
  return new Map([...names].map(([id, groups]) => [id, [...groups]]));
}

export function PersonProfileRef(props: {
  person: ComponentProps<typeof HxPresentationCard>["card"] & { name: string; id?: string };
  name?: string;
  label?: JSX.Element;
  avatar?: JSX.Element;
  avatarClass?: string;
  /** only the avatar is shown; the name stays the accessible label. */
  avatarOnly?: boolean;
  presence?: ComponentProps<typeof HxPresentationCard>["presence"];
  summary?: JSX.Element;
  groups?: readonly string[];
  apps?: readonly string[];
  onOpenPerson?: () => void;
}) {
  const t = useT();
  const profiles = useContext(PersonProfiles);
  const friend = () => props.person.id ? profiles?.friend(props.person.id) : undefined;
  const visibleName = () => props.name ?? (props.label ? props.person.name : friend()?.alias || props.person.name);
  const person = () => friend()?.person ?? props.person;
  const open = () => props.onOpenPerson ?? (friend() ? () => profiles?.open(props.person.id!) : undefined);
  const avatar = () => <HxPresentationCard card={person()} avatarOnly
    presence={props.presence ?? friend()?.presence} class={props.avatarClass} />;
  return <PersonRef name={visibleName()} label={props.label} avatarOnly={props.avatarOnly}
    avatar={props.avatar ?? avatar()} onOpenPerson={() => open()?.()}
    card={onOpenPerson => <PersonRefCard name={visibleName()} avatar={avatar()}
      summary={props.summary ?? (person().bio || person().description)}
      groups={props.groups ?? (props.person.id ? profiles?.groups(props.person.id) : undefined)}
      apps={props.apps}
      actions={[t("friends-open-details-for", { name: visibleName() })]} onOpenPerson={open() ? onOpenPerson : undefined} />} />;
}
