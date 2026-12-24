import { createSignal } from "solid-js";
import type { FriendAction, FriendView } from "../../../panel/view-models/friend-list.js";
import { FriendDetail, type FriendDetailRemoveStep } from "../friends/friend-detail.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";

/** the friend detail screen with its local state; changes go through the peer's friend management. */
export function FriendDetailPanel(props: {
  friend: FriendView;
  /** every tag in use, to offer the ones this friend does not have. */
  allTags: readonly string[];
  manage: (action: FriendAction, value?: string) => Promise<boolean>;
  onBack: () => void;
}) {
  const t = useT();
  const formatDate = useDateFormatter();
  const [aliasDraft, setAliasDraft] = createSignal<string>();
  const [copied, setCopied] = createSignal(false);
  const [removeStep, setRemoveStep] = createSignal<FriendDetailRemoveStep>("idle");
  const id = () => props.friend.person.id;
  const tags = () => props.friend.tags ?? [];
  const added = () => props.friend.addedAt === undefined ? "" : formatDate(props.friend.addedAt, "day");

  return (
    <FriendDetail
      person={props.friend.person}
      presence={props.friend.presence}
      alias={props.friend.alias}
      aliasEditing={aliasDraft() !== undefined}
      aliasDraft={aliasDraft()}
      shortId={id().length > 24 ? `${id().slice(0, 14)}…${id().slice(-6)}` : id()}
      fullId={id()}
      copied={copied()}
      tags={tags()}
      availableTags={props.allTags.filter(tag => !tags().includes(tag))}
      addedLabel={added() ? t("friends-detail-added-on", { date: added() }) : ""}
      addedAt={props.friend.addedAt === undefined ? "" : new Date(props.friend.addedAt).toISOString()}
      removeStep={removeStep()}
      onBack={props.onBack}
      onAliasEdit={() => setAliasDraft(props.friend.alias ?? "")}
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
