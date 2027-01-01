import { createContext, Show, useContext, type ComponentProps, type JSX } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import type { PeerGroupsSnapshot } from "../../../peer/groups.js";
import { PersonRef, PersonRefCard } from "../patterns/person-ref/index.jsx";
import { HxPresentationCard } from "../presentation/index.js";
import { bioPreview, HxCardBio, HxPersonAbout, statusLineText } from "../presentation/presentation-card.jsx";
import { PeerKeyDisplay } from "../shared/peer-key-display.jsx";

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
  person: ComponentProps<typeof HxPresentationCard>["card"] & Pick<PersonView, "name" | "profile">;
  name?: string;
  label?: JSX.Element;
  avatar?: JSX.Element;
  avatarClass?: string;
  /** only the avatar is shown; the name stays the accessible label. */
  avatarOnly?: boolean;
  presence?: ComponentProps<typeof HxPresentationCard>["presence"];
  /** a name-only trigger, for places that already show the avatar. */
  nameOnly?: boolean;
  /** shows the status or bio under the name, beside the avatar. */
  showDetail?: boolean;
  groups?: readonly string[];
  apps?: readonly string[];
  onOpenPerson?: () => void;
}) {
  const profiles = useContext(PersonProfiles);
  const friend = () => props.person.id ? profiles?.friend(props.person.id) : undefined;
  const directoryPerson = () => props.person.profile ? undefined : friend();
  const visibleName = () => props.name ?? (props.label ? props.person.name : directoryPerson()?.alias || props.person.name);
  const person = () => directoryPerson()?.person ?? props.person;
  const open = () => props.onOpenPerson ?? (friend() ? () => profiles?.open(props.person.id!) : undefined);
  const avatar = () => <HxPresentationCard card={person()} avatarOnly
    presence={props.presence ?? directoryPerson()?.presence} class={props.avatarClass} />;
  const detail = () => props.showDetail && !props.avatarOnly
    ? statusLineText(person()) || person().bio || person().description : undefined;
  const long = () => {
    const text = detail();
    return text && bioPreview(text) !== text ? text : undefined;
  };
  const trigger = (summary?: () => string | undefined) => <PersonRef name={visibleName()} label={props.label} avatarOnly={props.avatarOnly}
    detail={summary?.()}
    avatar={props.nameOnly ? undefined : props.avatar ?? avatar()} onOpenPerson={() => open()?.()}
    card={onOpenPerson => <PersonRefCard name={visibleName()} avatar={avatar()}
      summary={<HxPersonAbout person={person()} />}
      groups={props.groups ?? (props.person.id && !props.person.profile ? profiles?.groups(props.person.id) : undefined)}
      apps={props.apps} onOpenPerson={open() ? onOpenPerson : undefined}
      footer={props.person.id ? <PeerKeyDisplay value={props.person.id} /> : undefined} />} />
  return <Show when={long()} fallback={trigger(detail)}>{text =>
    <span class="hx-person-ref-summary">{trigger()}<HxCardBio text={text()} /></span>
  }</Show>;
}
