import { Show } from "solid-js";
import type { SocialLimitCounts } from "../../../social/core/limits.js";
import type { PeerSnapshot } from "../../../peer/api.js";
import { useT } from "../i18n/context.jsx";

type Limit = keyof SocialLimitCounts | "groupMembers" | "tagsPerFriend" | "inboxItems";

const messages = {
  friends: "limits-friends",
  groups: "limits-groups",
  groupMembers: "limits-group-members",
  pendingInvites: "limits-pending-invites",
  receivedInvites: "limits-received-invites",
  pendingRequests: "limits-pending-requests",
  tags: "limits-tags",
  tagsPerFriend: "limits-tags-per-friend",
  inboxItems: "limits-inbox-items",
} as const satisfies Record<Limit, string>;

export function LimitNotice(props: {
  limit: Limit;
  limits?: { effective: Partial<PeerSnapshot["limits"]["effective"]>; current?: Partial<Record<Limit, number>> };
  max?: number;
  current?: number;
}) {
  const t = useT();
  const reached = () => {
    const max = props.max ?? props.limits?.effective[props.limit];
    const current = props.current ?? props.limits?.current?.[props.limit];
    return max !== undefined && current !== undefined && current >= max ? { max } : undefined;
  };
  return <Show when={reached()}>{values =>
    <div class="hx-flow-notice" role="status"><p>{t(messages[props.limit], values())}</p></div>
  }</Show>;
}
