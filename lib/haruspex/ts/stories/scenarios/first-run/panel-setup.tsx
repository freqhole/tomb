import { createBootstrap } from "@freqhole/haruspex/peer/bootstrap";
import { FirstRunFlow, PanelToolbar, SocialPanel, useT } from "@freqhole/haruspex/solid/ui";
import { createBootstrapTestPorts } from "@freqhole/haruspex/testing";
import { createSignal, createUniqueId, onCleanup, Show } from "solid-js";
import { Flyout } from "../../_stage/stage";
import "../../_stage/scenario-surface.css";

export function PanelSetup(props: { open: boolean; onOpenChange: (open: boolean) => void; onReady?: () => void }) {
  const t = useT();
  const bootstrap = createBootstrap(createBootstrapTestPorts("nancy").ports);
  const [state, setState] = createSignal(bootstrap.state());
  const id = createUniqueId();
  let disposed = false;
  const unsubscribe = bootstrap.subscribe(next => {
    if (!disposed) {
      setState(next);
      if (next.phase === "ready") props.onReady?.();
    } else if (next.phase === "ready") {
      unsubscribe();
      void next.peer.close().catch(error => console.error("could not close setup scenario peer", error));
    } else if (next.phase === "empty" || next.phase === "failed") {
      unsubscribe();
    }
  });
  onCleanup(() => {
    disposed = true;
    const current = bootstrap.state();
    if (current.phase === "ready") {
      unsubscribe();
      void current.peer.close().catch(error => console.error("could not close setup scenario peer", error));
    } else if (current.phase !== "checking" && current.phase !== "creating") {
      unsubscribe();
    }
    void bootstrap.cancel().then(result => {
      if (!result.ok && result.reason !== "busy") console.error("could not cancel setup scenario", result);
    });
  });
  const peer = () => {
    const current = state();
    return current.phase === "ready" ? current.peer : undefined;
  };
  return (
    <Show when={peer()} fallback={
      <>
        <PanelToolbar me={{ id: "", name: t("first-run-choice-title"), initials: "", tone: "pink", description: "" }}
          presence="offline" requestCount={0} open={props.open} onToggle={() => props.onOpenChange(!props.open)} ariaControls={id} />
        <Flyout id={id} open={props.open} onClose={() => props.onOpenChange(false)} anchor={undefined}>
          <div class="sb-scenario-surface">
            <FirstRunFlow bootstrap={bootstrap}>{() => null}</FirstRunFlow>
          </div>
        </Flyout>
      </>
    }>
      {ready => <SocialPanel peer={ready()} open={props.open} onOpenChange={props.onOpenChange} Flyout={Flyout} />}
    </Show>
  );
}
