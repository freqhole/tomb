import { createMemo, createSignal, Show } from "solid-js";
import { parsePeerKey, type PeerKey } from "../../../identity/foundation/index.js";
import type { FriendAction, FriendListViewModel } from "../../../panel/view-models/friend-list.js";
import { AddFriendSheet } from "../friends/add-friend-sheet.jsx";
import { FriendList } from "../friends/friend-list.jsx";
import { useT } from "../i18n/context.jsx";
import { SegmentedChoice } from "../settings/segmented-choice.jsx";
import type { PeerGroups, PeerGroupsSnapshot } from "../../../peer/groups.js";
import { FriendDetailPanel } from "./friend-detail-panel.jsx";
import { GroupsTab } from "./groups-tab.jsx";

export function FriendsTab(props: {
  model: FriendListViewModel;
  groups?: PeerGroupsSnapshot;
  groupApi?: PeerGroups;
  view: () => "friends" | "groups";
  onViewChange: (view: "friends" | "groups") => void;
  selectedGroupId: () => string | undefined;
  onSelectedGroupChange: (id: string | undefined) => void;
  adding: boolean;
  busy: boolean;
  onBack: () => void;
  addFriend: (key: PeerKey, introduction: string) => Promise<boolean>;
  /** alias, tag, untag or remove a friend; without it rows do not open a detail. */
  manage?: (personId: string, action: FriendAction, value?: string) => Promise<boolean>;
  showUnavailable?: boolean;
}) {
  const t = useT();
  const [peerId, setPeerId] = createSignal("");
  const [intro, setIntro] = createSignal("");
  const [invalid, setInvalid] = createSignal(false);
  const [opened, setOpened] = createSignal<string>();
  const [showing, setShowing] = createSignal(false);
  const friends = createMemo(() => props.model.groups.flatMap(group => group.friends));
  const openFriend = createMemo(() => {
    const id = opened();
    return showing() && id ? friends().find(friend => friend.person.id === id) : undefined;
  });
  let listHost: HTMLDivElement | undefined;
  // back to the list puts focus on the row that was open.
  const back = () => {
    setShowing(false);
    listHost?.querySelector('[aria-current="true"]')?.closest<HTMLElement>('[role="listitem"]')?.focus();
  };
  const allTags = createMemo(() => [...new Set(friends().flatMap(friend => friend.tags ?? []))].sort((a, b) => a.localeCompare(b)));
  const sharedGroups = (personId: string) => {
    const groups = props.groups;
    if (!groups) return undefined;
    return [
      ...groups.owned.filter(group => group.members.some(member => member.person.id === personId)),
      ...groups.memberOf.filter(group => group.owner.id === personId),
    ].map(group => group.name ?? "").filter(Boolean);
  };
  const send = async () => {
    const key = parsePeerKey(peerId().trim());
    setInvalid(!key.ok);
    if (key.ok && await props.addFriend(key.peer_key, intro())) {
      setPeerId("");
      setIntro("");
      props.onBack();
    }
  };

  return (
    <Show when={props.adding} fallback={
      <>
        <Show when={props.groupApi && props.groups}>
          <div data-tour="groups-segment">
            <SegmentedChoice label={t("friends-social-views")} value={props.view()}
              options={[
                { value: "friends", label: t("friends-view-friends") },
                { value: "groups", label: t("friends-view-groups") },
              ]}
              onChange={props.onViewChange} />
          </div>
        </Show>
        <Show when={props.groupApi && props.groups}>
          <div hidden={props.view() !== "groups"}>
            <GroupsTab snapshot={props.groups!} friends={props.model} groups={props.groupApi!}
              selectedId={props.selectedGroupId} onSelectedIdChange={props.onSelectedGroupChange} />
          </div>
        </Show>
        <div hidden={Boolean(props.groupApi && props.groups && props.view() === "groups")}>
            {/* the list stays mounted under the detail, so its search, filters and sections survive a visit. */}
            <div hidden={Boolean(openFriend())} ref={element => (listHost = element)}>
              <FriendList model={props.model} selectedId={opened()} groupsOf={sharedGroups}
                onOpen={props.manage ? personId => { setOpened(personId); setShowing(true); } : undefined} />
            </div>
            <Show when={openFriend()}>{friend => (
              <FriendDetailPanel friend={friend()} allTags={allTags()} onBack={back}
                manage={(action, value) => props.manage?.(friend().person.id, action, value) ?? Promise.resolve(false)} />
            )}</Show>
            <Show when={props.showUnavailable && !props.groupApi}>
              <button type="button" class="hx-button hx-button--secondary" disabled>
                {t("panel-not-available", { capability: "peer.groups" })}
              </button>
            </Show>
            <Show when={props.showUnavailable && friends().length}>
              {/* needs: peer.relayMarker */}
              <button type="button" class="hx-button hx-button--secondary" disabled>
                {t("panel-not-available", { capability: "peer.relayMarker" })}
              </button>
            </Show>
        </div>
      </>
    }>
      <Show when={invalid()}><p role="alert">{t("panel-add-id-invalid")}</p></Show>
      <AddFriendSheet idOnly model={{ state: props.busy ? "pending" : "composing", tab: "id",
        introduction: intro(), peerId: peerId(), status: props.busy ? t("requests-status-sending") : "", detail: "" }}
        onPeerIdChange={value => { setPeerId(value); setInvalid(false); }} onIntroductionChange={setIntro}
        onSend={() => { void send(); }} onCancel={props.onBack} />
    </Show>
  );
}
