import { createSignal } from "solid-js";
import type { FriendAction, FriendView } from "../../../panel/view-models/friend-list.js";
import type { FriendDetailView } from "../../../panel/view-models/friend-detail.js";
import { FriendDetail, type FriendDetailProps, type FriendDetailRemoveStep } from "../friends/friend-detail.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";

export type FriendDetailEntry = NonNullable<FriendDetailProps["initialFocus"]>;

/** the friend detail screen with its local state; changes go through the peer's friend management. */
export function FriendDetailPanel(props: {
  friend: FriendView;
  detail?: FriendDetailView;
  /** every tag in use, to offer the ones this friend does not have. */
  allTags: readonly string[];
  apps?: FriendDetailProps["apps"];
  onOpenApp?: FriendDetailProps["onOpenApp"];
  selectedApp?: string;
  entry?: FriendDetailEntry;
  manage: (action: FriendAction, value?: string) => Promise<boolean>;
  onBack: () => void;
  onChat?: () => void;
}) {
  const t = useT();
  const formatDate = useDateFormatter();
  const friend = () => props.detail ?? props.friend;
  const [aliasDraft, setAliasDraft] = createSignal(props.entry === "alias" ? friend().alias ?? "" : undefined);
  const [copied, setCopied] = createSignal(false);
  const [removeStep, setRemoveStep] = createSignal<FriendDetailRemoveStep>(props.entry === "remove" ? "confirming" : "idle");
  const id = () => friend().person.id;
  const tags = () => friend().tags ?? [];
  const added = () => props.friend.addedAt === undefined ? "" : formatDate(props.friend.addedAt, "day");

  return (
    <FriendDetail
      person={friend().person}
      presence={friend().presence}
      alias={friend().alias}
      aliasEditing={aliasDraft() !== undefined}
      aliasDraft={aliasDraft()}
      initialFocus={props.entry}
      shortId={id().length > 24 ? `${id().slice(0, 14)}…${id().slice(-6)}` : id()}
      fullId={id()}
      copied={copied()}
      tags={tags()}
      tagLimits={props.detail?.limits}
      sharedGroups={props.detail?.sharedGroups}
      apps={props.apps}
      onOpenApp={props.onOpenApp}
      selectedApp={props.selectedApp}
      availableTags={props.allTags.filter(tag => !tags().includes(tag))}
      addedLabel={added() ? t("friends-detail-added-on", { date: added() }) : ""}
      addedAt={props.friend.addedAt === undefined ? "" : new Date(props.friend.addedAt).toISOString()}
      removeStep={removeStep()}
      onBack={props.onBack}
      onChat={props.onChat}
      onAliasEdit={() => setAliasDraft(friend().alias ?? "")}
      onAliasDraftChange={setAliasDraft}
      onAliasSave={() => {
        const alias = aliasDraft()?.trim() ?? "";
        void props.manage("alias", alias).then(ok => { if (ok) setAliasDraft(undefined); });
      }}
      onAliasCancel={() => setAliasDraft(undefined)}
      onCopyId={fullId => {
        void navigator.clipboard?.writeText(fullId).then(() => setCopied(true), () => setCopied(false));
      }}
      onAddTag={tag => { void props.manage("tag", tag); }}
      onCreateTag={tag => { void props.manage("tag", tag); }}
      onRemoveTag={tag => { void props.manage("untag", tag); }}
      onRemove={() => setRemoveStep("confirming")}
      onBlock={props.detail?.actions.includes("block") ? () => { void props.manage("block").then(ok => { if (ok) props.onBack(); }); } : undefined}
      onRemoveCancel={() => setRemoveStep("idle")}
      onRemoveConfirm={() => {
        setRemoveStep("removing");
        void props.manage("remove").then(ok => {
          if (ok) props.onBack();
          else setRemoveStep("idle");
        });
      }}
    />
  );
}
