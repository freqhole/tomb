import { createUniqueId, Match, Switch } from "solid-js";
import { HxKnockRequestFields } from "./knock-request-fields.jsx";
import { useT } from "../i18n/context.jsx";

export function AccessRequest(props: {
  resource: string;
  name: string;
  status: "draft" | "pending" | "approved" | "denied" | "expired" | "failed"; // needs: peer.accessRequests
  onSubmit: (name: string, message: string) => void;
}) {
  const id = createUniqueId();
  const t = useT();
  return (
    <section class="hx-flow" aria-label={t("access-knock-label")}>
      <h2>{t("access-knock-title", { resource: props.resource })}</h2>
      <Switch>
        <Match when={props.status === "draft"}>
          <form onSubmit={event => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            props.onSubmit(String(data.get("username") ?? ""), String(data.get("message") ?? ""));
          }}>
            <HxKnockRequestFields idPrefix={id} initialUsername={props.name} />
            <button type="submit" class="hx-button hx-button--primary">{t("access-knock-label")}</button>
          </form>
        </Match>
        <Match when={props.status !== "draft" && props.status}>{status => (
          <p role={status() === "failed" ? "alert" : "status"}>{t(`access-knock-${status()}`)}</p>
        )}</Match>
      </Switch>
    </section>
  );
}
