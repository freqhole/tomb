import { createSignal, Show } from "solid-js";
import { useT } from "../i18n/context.jsx";

export function CreateGroup(props: {
  status?: "saving" | "failed";
  onCreate: (group: { name: string; description: string }) => void;
}) {
  const t = useT();
  const [name, setName] = createSignal("");
  return (
    <section class="hx-flow" aria-label={t("groups-create")}>
      <h2>{t("groups-create")}</h2>
      <form onSubmit={event => {
        event.preventDefault();
        const description = new FormData(event.currentTarget).get("description");
        props.onCreate({ name: name(), description: typeof description === "string" ? description.trim() : "" });
      }}>
        <label>{t("groups-name")}<input required onInput={event => setName(event.currentTarget.value.trim())} /></label>
        <label>{t("groups-description")}<input name="description" /></label>
        <Show when={props.status === "failed"}><p role="alert">{t("groups-create-failed")}</p></Show>
        <button type="submit" class="hx-button hx-button--primary" disabled={!name() || props.status === "saving"}>
          {t(props.status === "saving" ? "groups-creating" : "groups-create")}
        </button>
      </form>
    </section>
  );
}
