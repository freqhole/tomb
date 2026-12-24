import { HxInboxPanel, InboxAppCard, type HxInboxPanelProps, type InboxAppCardProps } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { Pane, Stage } from "../../_stage/stage";
import { mixedInbox, musicShare, opaqueItem } from "../../components/inbox/fixtures";

export interface CrossAppInboxArgs {
  "nancy.inbox.onAction": NonNullable<HxInboxPanelProps["onAction"]>;
  "sluggo.music.onAction": NonNullable<InboxAppCardProps["onAction"]>;
  "fritzi.opaque.onAction": NonNullable<InboxAppCardProps["onAction"]>;
}

const sampleShares = mixedInbox.shares ?? [];
if (sampleShares.length < 2) throw new Error("sample inbox shares are missing");

export function CrossAppInboxScenario(props: {
  args?: Partial<CrossAppInboxArgs>;
  onStatus?: (message: string) => void;
  actionsMount?: HTMLElement;
}) {
  const [shares, setShares] = createSignal(props.actionsMount ? [] : sampleShares);
  const addShare = (index: number) => {
    const item = sampleShares[index];
    setShares(current => current.some(existing => existing.id === item.id) ? current : [...current, item]);
    props.onStatus?.(index === 0 ? "sluggo shared a sample mix." : "fritzi sent a sample unknown item.");
  };
  return (
    <>
    <Stage ariaLabel="inbox and cross-app card examples">
      <Pane cast="nancy" name="nancy · mixed inbox">
        <HxInboxPanel input={{ ...mixedInbox, shares: shares() }} initialTab="shares" onAction={(...action) => {
          props.args?.["nancy.inbox.onAction"]?.(...action);
          props.onStatus?.("a sample inbox action was selected.");
        }} />
      </Pane>
      <Show when={!props.actionsMount}><Pane cast="sluggo" name="sluggo · music share">
        <InboxAppCard {...musicShare} onAction={(action, id) => {
          props.args?.["sluggo.music.onAction"]?.(action, id);
          props.onStatus?.(`sample music share action: ${action}.`);
        }} />
      </Pane>
      <Pane cast="fritzi" name="aunt fritzi · unknown app kind">
        <InboxAppCard {...opaqueItem} onAction={(action, id) => {
          props.args?.["fritzi.opaque.onAction"]?.(action, id);
          props.onStatus?.(`sample unknown app action: ${action}.`);
        }} />
      </Pane></Show>
    </Stage>
    <Show when={props.actionsMount}>{mount => (
      <Portal mount={mount()}>
        <div class="sb-tour__actions">
          <button type="button" class="hx-button hx-button--secondary" onClick={() => addShare(0)}>sluggo shares a mix</button>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => addShare(1)}>fritzi sends an unknown item</button>
        </div>
      </Portal>
    )}</Show>
    </>
  );
}
