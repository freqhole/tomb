import { createSignal, For, Show } from "solid-js";
import type { LychgateAccountState } from "../lychgate/lychgate-account.js";
import { useT } from "../ui/i18n/context.jsx";
import { HxPresentationCard } from "../ui/presentation/index.js";
import { shortId } from "../ui/presentation/presentation-card.jsx";

export interface GroupPanelProps {
  state: LychgateAccountState;
  /** defaults to true; disable when the host already displays the state error. */
  showError?: boolean;
  classes?: Partial<
    Record<
      | "section"
      | "title"
      | "error"
      | "form"
      | "label"
      | "input"
      | "submit"
      | "list"
      | "row"
      | "name"
      | "status"
      | "action"
      | "members"
      | "membersTitle"
      | "memberCount",
      string
    >
  >;
}

export function GroupPanel(props: GroupPanelProps) {
  const t = useT();
  const [name, setName] = createSignal("");
  const [member, setMember] = createSignal("");
  return (
    <section aria-label={t("groups-region")} class={props.classes?.section}>
      <h2 class={props.classes?.title}>{t("groups-title")}</h2>
      <Show when={props.showError !== false && props.state.error()}>
        {(error) => <p class={props.classes?.error} role="alert">{error()}</p>}
      </Show>
      <form
        class={props.classes?.form}
        onSubmit={(event) => {
          event.preventDefault();
          void props.state.createGroup(name());
        }}
      >
        <label class={props.classes?.label}>
          {t("group-name")}
          <input
            class={props.classes?.input}
            value={name()}
            onInput={(event) => setName(event.currentTarget.value)}
            required
          />
        </label>
        <button class={props.classes?.submit} disabled={props.state.loading()}>
          {t("group-create")}
        </button>
      </form>
      <ul class={props.classes?.list}>
        <For each={props.state.groups()}>
          {(group) => (
            <li class={props.classes?.row}>
              <HxPresentationCard card={group} class={props.classes?.name} />
              <Show
                when={group.is_admin}
                fallback={<span class={props.classes?.status}>{t("group-member")}</span>}
              >
                <button
                  class={props.classes?.action}
                  disabled={props.state.loading()}
                  onClick={() => props.state.selectGroup(group.id)}
                >
                  {t("group-manage", { name: group.name })}
                </button>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={props.state.members()}>
        {(members) => (
          <div class={props.classes?.members}>
            <h3 class={props.classes?.membersTitle}>{t("group-members")}</h3>
            <p class={props.classes?.memberCount}>
              {t("group-member-count", { count: members().length })}
            </p>
            <form
              class={props.classes?.form}
              onSubmit={(event) => {
                event.preventDefault();
                void props.state.changeMember(member(), "add");
              }}
            >
              <label class={props.classes?.label}>
                {t("account-id")}
                <input
                  class={props.classes?.input}
                  value={member()}
                  onInput={(event) => setMember(event.currentTarget.value)}
                  required
                />
              </label>
              <button class={props.classes?.submit} disabled={props.state.loading()}>
                {t("group-add-member")}
              </button>
            </form>
            <ul class={props.classes?.list}>
              <For each={members()}>
                {(entry) => (
                  <li class={props.classes?.row}>
                    <HxPresentationCard card={{ name: entry.username ?? shortId(entry.identity_id) }} class={props.classes?.name}>
                      <Show when={entry.is_admin}><span class={props.classes?.status}>{t("group-admin")}</span></Show>
                    </HxPresentationCard>
                    <button
                      class={props.classes?.action}
                      disabled={props.state.loading()}
                      onClick={() =>
                        props.state.changeMember(
                          entry.identity_id,
                          entry.is_admin ? "demote" : "promote",
                        )
                      }
                    >
                      {t(entry.is_admin ? "group-demote" : "group-promote", {
                        name: entry.username ?? shortId(entry.identity_id),
                      })}
                    </button>{" "}
                    <button
                      class={props.classes?.action}
                      disabled={props.state.loading()}
                      onClick={() => props.state.changeMember(entry.identity_id, "remove")}
                    >
                      {t("group-remove", { name: entry.username ?? shortId(entry.identity_id) })}
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </div>
        )}
      </Show>
    </section>
  );
}
