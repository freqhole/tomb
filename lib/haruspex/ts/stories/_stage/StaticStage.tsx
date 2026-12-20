import { AddFriendSheet, type AddFriendViewModel } from "@freqhole/haruspex/solid/ui";

export interface StaticStageProps {
  nancy: AddFriendViewModel;
  sluggo: AddFriendViewModel;
  fritzi: AddFriendViewModel;
}

export function StaticStage(props: StaticStageProps) {
  return (
    <main>
      <div role="region" aria-label="friend request examples" tabIndex={0} style={{ display: "flex", "align-items": "flex-start", gap: "var(--hx-space-6)", "overflow-x": "auto" }}>
        <section style={{ flex: "0 0 24rem" }}>
          <h2>nancy</h2>
          <AddFriendSheet model={props.nancy} ariaLabel="add a friend for nancy" navigationAriaLabel="ways to add a friend for nancy" />
        </section>
        <section style={{ flex: "0 0 24rem" }}>
          <h2>sluggo</h2>
          <AddFriendSheet model={props.sluggo} ariaLabel="add a friend for sluggo" navigationAriaLabel="ways to add a friend for sluggo" />
        </section>
        <section style={{ flex: "0 0 24rem" }}>
          <h2>fritzi</h2>
          <AddFriendSheet model={props.fritzi} ariaLabel="add a friend for fritzi" navigationAriaLabel="ways to add a friend for fritzi" />
        </section>
      </div>
    </main>
  );
}
