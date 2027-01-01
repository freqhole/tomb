import { createSignal, createUniqueId, Match, Show, Switch, type JSX } from "solid-js";
import { REQUEST_INTRO_MAX_CHARS, validRequestIntro } from "../../../social/request/wire.js";
import { HxKnockRequestFields } from "./knock-request-fields.jsx";
import { useT } from "../i18n/context.jsx";

export function AccessRequest(props: {
  resource: string;
  name: string;
  scope?: "group";
  status: "draft" | "pending" | "approved" | "denied" | "expired" | "failed"; // needs: peer.accessRequests
  onSubmit: (name: string, message: string) => void;
  /** extra choices sent with the request, shown above the submit button. */
  children?: JSX.Element;
}) {
  const id = createUniqueId();
  const t = useT();
  const [introInvalid, setIntroInvalid] = createSignal(false);
  const label = () => t(props.scope === "group" ? "directory-ask-to-join" : "access-knock-label");
  return (
    <section class="hx-flow" aria-label={label()}>
      <h2>{t(props.scope === "group" ? "directory-join-title" : "access-knock-title", { resource: props.resource })}</h2>
      <Switch>
        <Match when={props.status === "draft"}>
          <form onSubmit={event => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const message = String(data.get("message") ?? "");
            setIntroInvalid(!validRequestIntro(message));
            if (!introInvalid()) props.onSubmit(String(data.get("username") ?? ""), message);
          }}>
            <HxKnockRequestFields idPrefix={id} initialUsername={props.name} scope={props.scope} resource={props.resource}
              onMessageChange={message => setIntroInvalid(!validRequestIntro(message))} />
            <Show when={introInvalid()}>
              <p role="alert">{t("request-intro-too-long", { count: REQUEST_INTRO_MAX_CHARS })}</p>
            </Show>
            {props.children}
            <button type="submit" class="hx-button hx-button--primary" disabled={introInvalid()}>{label()}</button>
          </form>
        </Match>
        <Match when={props.status !== "draft" && props.status}>{status => (
          <p role={status() === "failed" ? "alert" : "status"}>{t(`access-knock-${status()}`)}</p>
        )}</Match>
      </Switch>
    </section>
  );
}
