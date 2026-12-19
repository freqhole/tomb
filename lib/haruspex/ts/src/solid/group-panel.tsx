import { createSignal, For, Show } from "solid-js";
import type { HubAccountState } from "./hub-account.js";
import { defaultUiTranslator, type UiTranslator } from "../i18n/index.js";

export interface GroupPanelProps {
  state: HubAccountState;
  translate?: UiTranslator;
}

export function GroupPanel(props: GroupPanelProps) {
  const t = props.translate ?? defaultUiTranslator;
  const [name, setName] = createSignal("");
  const [member, setMember] = createSignal("");
  return (
    <section aria-label={t("groups-region")}>
      <h2>{t("groups-title")}</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void props.state.createGroup(name());
        }}
      >
        <label>
          {t("group-name")}
          <input value={name()} onInput={(event) => setName(event.currentTarget.value)} required />
        </label>
        <button disabled={props.state.loading()}>{t("group-create")}</button>
      </form>
      <ul>
        <For each={props.state.groups()}>
          {(group) => (
            <li>
              <span>{group.name}</span>{" "}
              <Show when={group.is_admin} fallback={<span>{t("group-member")}</span>}>
                <button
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
          <div>
            <h3>{t("group-members")}</h3>
            <p>{t("group-member-count", { count: members().length })}</p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void props.state.changeMember(member(), "add");
              }}
            >
              <label>
                {t("account-id")}
                <input
                  value={member()}
                  onInput={(event) => setMember(event.currentTarget.value)}
                  required
                />
              </label>
              <button disabled={props.state.loading()}>{t("group-add-member")}</button>
            </form>
            <ul>
              <For each={members()}>
                {(entry) => (
                  <li>
                    <span>
                      {entry.username ?? entry.identity_id} {entry.is_admin ? t("group-admin") : ""}
                    </span>{" "}
                    <button
                      disabled={props.state.loading()}
                      onClick={() =>
                        props.state.changeMember(
                          entry.identity_id,
                          entry.is_admin ? "demote" : "promote",
                        )
                      }
                    >
                      {t(entry.is_admin ? "group-demote" : "group-promote", {
                        name: entry.username ?? entry.identity_id,
                      })}
                    </button>{" "}
                    <button
                      disabled={props.state.loading()}
                      onClick={() => props.state.changeMember(entry.identity_id, "remove")}
                    >
                      {t("group-remove", { name: entry.username ?? entry.identity_id })}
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
