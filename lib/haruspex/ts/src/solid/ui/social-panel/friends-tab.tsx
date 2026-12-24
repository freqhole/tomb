import { createMemo, createSignal, For, Show } from "solid-js";
import { parsePeerKey, type PeerKey } from "../../../identity/foundation/index.js";
import type { FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import { AddFriendSheet } from "../friends/add-friend-sheet.jsx";
import { FriendTagSection } from "../friends/friend-tag-section.jsx";
import { useT } from "../i18n/context.jsx";
import { SegmentedChoice } from "../settings/segmented-choice.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { PresenceDot } from "../people/presence-dot.jsx";
import { EmptyState } from "../shared/empty-state.jsx";
import type { PeerGroups, PeerGroupsSnapshot } from "../../../peer/groups.js";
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
  showUnavailable?: boolean;
}) {
  const t = useT();
  const [peerId, setPeerId] = createSignal("");
  const [intro, setIntro] = createSignal("");
  const [invalid, setInvalid] = createSignal(false);
  const [closed, setClosed] = createSignal<ReadonlySet<string | null>>(new Set());
  const groups = createMemo(() => {
    const groups = new Map<string | null, FriendView[]>();
    for (const { friends } of props.model.groups) {
      for (const friend of friends) {
        for (const tag of friend.tags?.length ? friend.tags : [null]) {
          const group = groups.get(tag);
          if (group) group.push(friend);
          else groups.set(tag, [friend]);
        }
      }
    }
    return groups;
  });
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
            <For each={[...groups().keys()]} fallback={<EmptyState title={t("friends-list-empty")} detail={t("friends-list-empty-detail")} />}>{tag => (
              <FriendTagSection heading={tag ?? t("panel-untagged")} count={groups().get(tag)?.length ?? 0}
                open={!closed().has(tag)} onToggle={open => setClosed(previous => {
                  const next = new Set(previous);
                  if (open) next.delete(tag);
                  else next.add(tag);
                  return next;
                })}>
                <For each={groups().get(tag)}>{friend => (
                  <div class="hx-friend-list__row">
                    <PersonRow person={friend.alias ? { ...friend.person, name: friend.alias } : friend.person} />
                    <PresenceDot presence={friend.presence} />
                  </div>
                )}</For>
              </FriendTagSection>
            )}</For>
            <Show when={props.showUnavailable && !props.groupApi}>
              <button type="button" class="hx-button hx-button--secondary" disabled>
                {t("panel-not-available", { capability: "peer.groups" })}
              </button>
            </Show>
            <Show when={props.showUnavailable && groups().size}>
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
