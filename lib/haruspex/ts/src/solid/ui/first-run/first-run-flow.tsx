import { Match, onCleanup, onMount, Show, Switch, createSignal, type JSX } from "solid-js";
import type { Bootstrap, BootstrapError, BootstrapState } from "../../../peer/bootstrap/bootstrap.js";
import type { RemoteBootstrap } from "../../../peer/bootstrap/remote.js";
import type { Peer, PresenceAudience } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import { DeviceLink } from "../devices/device-link.jsx";
import { useT } from "../i18n/context.jsx";
import { FirstRun, type FirstRunAction, type FirstRunModel } from "./first-run.jsx";
import { firstRunModelFromBootstrap } from "./bootstrap-model.js";

export interface FirstRunFlowProps {
  bootstrap: Bootstrap | RemoteBootstrap;
  children: (peer: Peer | RemotePeer) => JSX.Element;
}

export function FirstRunFlow(props: FirstRunFlowProps) {
  const t = useT();
  const [state, setState] = createSignal<BootstrapState | { readonly phase: "ready"; readonly peer: RemotePeer }>(props.bootstrap.state());
  const [step, setStep] = createSignal<"welcome" | "choice" | "presence" | "name">("choice");
  const [audience, setAudience] = createSignal<PresenceAudience>("friends");
  const [name, setName] = createSignal("");
  const [localError, setLocalError] = createSignal<BootstrapError>();
  let linkAttempt = 0;
  const errorMessage = (error: BootstrapError) => {
    if (error.reason === "invalid_profile") return t(`first-run-error-invalid-${error.field}`);
    if (error.reason === "identity_exists") return t("first-run-error-identity-exists");
    if (error.reason === "link_unavailable") return t("first-run-error-link-unavailable");
    return t(`first-run-error-${error.reason}`);
  };
  const unsubscribe = props.bootstrap.subscribe(next => setState(next));
  onCleanup(() => {
    linkAttempt++;
    unsubscribe();
    void props.bootstrap.cancel();
  });
  onMount(() => { void props.bootstrap.open(); });

  const model = (): FirstRunModel | undefined => {
    const current = state();
    const error = localError();
    if (current.phase === "empty" && error) {
      return { step: "error", message: errorMessage(error) };
    }
    if (current.phase === "empty") {
      if (step() === "presence") return { step: "presence", audience: audience() };
      if (step() === "name") return { step: "name", name: name() };
      return { step: step() === "welcome" ? "welcome" : "choice" };
    }
    return firstRunModelFromBootstrap(current, errorMessage);
  };
  const currentError = () => {
    const current = state();
    return current.phase === "failed" ? current.error : localError();
  };
  const readyPeer = () => {
    const current = state();
    return current.phase === "ready" ? current.peer : undefined;
  };
  const linkOffer = () => {
    const current = state();
    return current.phase === "linking" ? current.offer : undefined;
  };
  const openExisting = async () => {
    setLocalError(undefined);
    const result = await props.bootstrap.open();
    if (!result.ok) setLocalError(result);
  };
  const create = async () => {
    setLocalError(undefined);
    const result = await props.bootstrap.createIdentity({
      name: name(), settings: { presenceAudience: audience() },
    });
    if (!result.ok) setLocalError(result);
  };
  const connect = async () => {
    const attempt = ++linkAttempt;
    setLocalError(undefined);
    const result = await props.bootstrap.connectExisting();
    if (attempt === linkAttempt && !result.ok) setLocalError(result);
  };
  const cancelLink = () => {
    linkAttempt++;
    setStep("choice");
    void props.bootstrap.cancel();
  };
  const action = (selected: FirstRunAction) => {
    setLocalError(undefined);
    switch (selected) {
      case "start": setStep("choice"); break;
      case "create": setStep("presence"); break;
      case "confirm-presence": setStep("name"); break;
      case "confirm-name": void create(); break;
      case "back":
        setStep(step() === "name" ? "presence" : step() === "choice" ? "welcome" : "choice");
        if (state().phase === "failed") void openExisting();
        break;
      case "retry": void openExisting(); break;
    }
  };

  return (
    <Switch>
      <Match when={state().phase === "ready"}>
        <Show when={readyPeer()}>{peer => props.children(peer())}</Show>
      </Match>
      <Match when={state().phase === "linking"}>
        <Show when={linkOffer()} fallback={<>
          <p role="status">{t("first-run-linking-detail")}</p>
          <button type="button" class="hx-button hx-button--secondary" onClick={cancelLink}>{t("devices-link-cancel")}</button>
        </>}>
          {offer => <DeviceLink
            offer={offer()}
            onConfirm={accepted => { void props.bootstrap.confirmLink(accepted); }}
            onCancel={cancelLink}
          />}
        </Show>
      </Match>
      <Match when={state().phase !== "ready" && state().phase !== "linking"}>
        <FirstRun
          model={model() ?? { step: "checking" }}
          onNameChange={setName}
          onAudienceChange={setAudience}
          onAction={action}
          onLink={props.bootstrap.capabilities().connectExisting ? () => { void connect(); } : undefined}
          onOpenExisting={currentError()?.reason === "identity_exists" ? () => { void openExisting(); } : undefined}
        />
      </Match>
    </Switch>
  );
}
