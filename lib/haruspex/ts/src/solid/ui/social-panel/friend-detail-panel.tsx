import { createSignal } from "solid-js";
import type { FriendAction, FriendView } from "../../../panel/view-models/friend-list.js";
import type { FriendDetailView } from "../../../panel/view-models/friend-detail.js";
import type { OutgoingFriendRequestView } from "../../../panel/view-models/friend-requests.js";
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

const noop = () => undefined;

/** a sent request not answered yet, opened from its pending row; resend hands the queued request back to the outbox, remove cancels it. */
export function PendingDetailPanel(props: {
  request: OutgoingFriendRequestView;
  onBack: () => void;
  resend?: (outboxId: string) => Promise<boolean>;
  remove?: () => Promise<boolean>;
}) {
  const [copied, setCopied] = createSignal(false);
  const [resending, setResending] = createSignal(false);
  const [removeStep, setRemoveStep] = createSignal<FriendDetailRemoveStep>("idle");
  const id = () => props.request.person.id;
  const outboxId = () => props.request.outboxId;
  return (
    <FriendDetail person={props.request.person} presence="unknown"
      shortId={id().length > 24 ? `${id().slice(0, 14)}…${id().slice(-6)}` : id()} fullId={id()} copied={copied()}
      tags={[]} availableTags={[]} addedLabel="" addedAt="" removeStep={removeStep()} onBack={props.onBack}
      pending={{
        delivery: props.request.delivery ?? "sent",
        resending: resending(),
        onResend: props.resend && outboxId() ? () => {
          setResending(true);
          void props.resend?.(outboxId()!).finally(() => setResending(false));
        } : undefined,
      }}
      onCopyId={fullId => {
        void navigator.clipboard?.writeText(fullId).then(() => setCopied(true), () => setCopied(false));
      }}
      onRemove={() => setRemoveStep("confirming")}
      onRemoveCancel={() => setRemoveStep("idle")}
      onRemoveConfirm={() => {
        setRemoveStep("removing");
        void (props.remove?.() ?? Promise.resolve(false)).then(ok => {
          if (ok) props.onBack();
          else setRemoveStep("idle");
        });
      }}
      onAliasEdit={noop} onAliasDraftChange={noop} onAliasSave={noop} onAliasCancel={noop}
      onAddTag={noop} onRemoveTag={noop} onCreateTag={noop} />
  );
}
