import type { PersonView, PresentationCard } from "./add-friend.js";
import type { VersionNoticeViewModel } from "./version-notice.js";

export interface GroupDirectoryView {
  group: PresentationCard; // needs: peer.groupDirectory
  visibility: "members" | "friends" | "listed"; // needs: peer.groupDirectory
  membership: boolean; // needs: peer.groupDirectory
  entries?: { // needs: peer.groupDirectory
    people: readonly PersonView[];
    apps: readonly {
      name: string;
      kind: "app" | "organization";
      version: string;
      namespaces: readonly string[];
      notice: VersionNoticeViewModel;
    }[];
  };
}
