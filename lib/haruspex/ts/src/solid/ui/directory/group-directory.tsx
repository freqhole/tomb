import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import type { GroupDirectoryView } from "../../../panel/view-models/group-directory.js";
import { useT } from "../i18n/context.jsx";
import { PersonRow } from "../people/person-row.jsx";
import { VersionNotice } from "../policy/version-notice.jsx";
import { HxPresentationCard } from "../presentation/index.js";

export function GroupDirectory(props: { model: GroupDirectoryView; joinRequest?: JSX.Element; onLeave: () => void }) {
  const t = useT();
  const [query, setQuery] = createSignal("");
  const results = createMemo(() => {
    const term = query().trim().toLowerCase();
    const hasTerm = (value: string) => value.toLowerCase().includes(term);
    return {
      people: props.model.entries?.people.filter(person => hasTerm(person.name)) ?? [],
      apps: props.model.entries?.apps.filter(app => hasTerm(app.name) || app.namespaces.some(hasTerm)) ?? [],
    };
  });
  return (
    <section class="hx-flow" aria-label={t("directory-title", { group: props.model.group.name })}>
      <HxPresentationCard card={props.model.group} heading kindLabel={t("directory-group-label")} />
      <p class="hx-flow__detail">{t(`directory-visibility-${props.model.visibility}`)}</p>
      <Show when={props.model.membership} fallback={props.joinRequest}>
        <aside class="hx-flow-notice">
          <strong>{t("directory-you-appear")}</strong>
          <p>{t("directory-leave-detail")}</p>
          <button type="button" class="hx-button hx-button--secondary" onClick={props.onLeave}>{t("directory-review-leave")}</button>
        </aside>
      </Show>
      <Show when={props.model.entries} fallback={<p>{t("directory-not-visible")}</p>}>
        <label>{t("directory-search")}<input type="search" value={query()} onInput={event => setQuery(event.currentTarget.value)} /></label>
        <Show when={results().people.length || results().apps.length}
          fallback={<p role="status">{t(query().trim() ? "directory-no-matches" : "directory-empty")}</p>}>
          <Show when={results().people.length}>
            <h3>{t("directory-people")}</h3>
            <ul class="hx-flow__list"><For each={results().people}>{person => (
              <li class="hx-flow__row"><PersonRow person={person} /></li>
            )}</For></ul>
          </Show>
          <Show when={results().apps.length}>
            <h3>{t("directory-apps")}</h3>
            <ul class="hx-flow__list"><For each={results().apps}>{app => (
              <li class="hx-flow__stack">
                <strong>{app.name}</strong>
                <dl class="hx-flow__facts">
                  <dt>{t("directory-app-kind")}</dt><dd>{t(`directory-kind-${app.kind}`)}</dd>
                  <dt>{t("directory-version")}</dt><dd>{app.version}</dd>
                  <dt>{t("directory-namespaces")}</dt><dd>{app.namespaces.join(", ") || t("directory-no-namespaces")}</dd>
                </dl>
                <VersionNotice notice={app.notice} />
                <Show when={app.notice.kind === "ok"}><p class="hx-flow__detail">{t("directory-no-version-notice")}</p></Show>
              </li>
            )}</For></ul>
          </Show>
        </Show>
      </Show>
    </section>
  );
}
