import { render } from "solid-js/web";
import { projectFriends, projectProfile } from "../../panel/people.js";
import type { InboxPanelInput, PanelTab } from "../../panel/view-model.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";
import type { ContactSnapshot } from "../../social/profile/contact.js";
import type { ProfileCard } from "../../social/core/model.js";
import { InboxPanel, type InboxPanelProps } from "./panel.js";

export interface InboxPanelDemoInput {
  inbox: InboxPanelInput;
  friends: readonly FriendEdgeRecord[];
  contacts: readonly ContactSnapshot[];
  profile: ProfileCard | null;
  initialTab?: PanelTab;
  onAction?: InboxPanelProps["onAction"];
}

/** the host supplies data that it has already authorized. */
export function mountInboxPanelDemo(host: Element, input: InboxPanelDemoInput): () => void {
  const cards: InboxPanelInput = {
    ...input.inbox,
    friends: projectFriends(input.friends, input.contacts),
    profile: projectProfile(input.profile),
  };
  return render(() => (
    <InboxPanel input={cards} initialTab={input.initialTab} onAction={input.onAction} />
  ), host);
}
