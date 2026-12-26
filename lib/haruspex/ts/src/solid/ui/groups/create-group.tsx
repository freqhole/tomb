import { createSignal, Show } from "solid-js";
import { useT } from "../i18n/context.jsx";
import { AccentPicker } from "../profile/accent-picker.jsx";

export interface CreateGroupDraft {
  name: string;
  description: string;
  /** a hex accent, only when `withAccent` is set and one was picked. */
  accent?: string;
  avatar?: string;
}

/** the create form behind a "new group" button; it closes once a create succeeds. */
export function CreateGroup(props: {
  status?: "saving" | "failed";
  /** starts expanded, e.g. when there are no groups yet. */
  open?: boolean;
  withAccent?: boolean;
  /** a promise resolving to false keeps the form open; anything else closes it. */
  onCreate: (group: CreateGroupDraft) => void | Promise<boolean>;
}) {
  const t = useT();
  const [open, setOpen] = createSignal(props.open ?? false);
  const [name, setName] = createSignal("");
  const [accent, setAccent] = createSignal("");
  const done = () => {
    setName("");
    setAccent("");
    setOpen(false);
  };
  return (
    <section class="hx-flow" aria-label={t("groups-create")}>
      <div class="hx-flow__actions">
        <button type="button" class="hx-button hx-button--secondary" aria-expanded={open()} onClick={() => setOpen(value => !value)}>
          {t("groups-new")}
        </button>
      </div>
      <Show when={open()}>
        <form onSubmit={event => {
          event.preventDefault();
          const description = new FormData(event.currentTarget).get("description");
          const result = props.onCreate({
            name: name(),
            description: typeof description === "string" ? description.trim() : "",
            ...(props.withAccent && accent() ? { accent: accent() } : {}),
          });
          if (result instanceof Promise) void result.then(ok => { if (ok) done(); });
          else done();
        }}>
          <label>{t("groups-name")}<input required onInput={event => setName(event.currentTarget.value.trim())} /></label>
          <label>{t("groups-description")}<input name="description" /></label>
          <Show when={props.withAccent}><AccentPicker value={accent()} onChange={setAccent} /></Show>
          <button type="submit" class="hx-button hx-button--primary" data-tour="group-create" disabled={!name() || props.status === "saving"}>
            {t(props.status === "saving" ? "groups-creating" : "groups-create")}
          </button>
        </form>
      </Show>
      <Show when={props.status === "failed"}><p role="alert">{t("groups-create-failed")}</p></Show>
    </section>
  );
}
