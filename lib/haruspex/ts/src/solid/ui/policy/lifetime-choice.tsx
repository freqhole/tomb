import { Match, Switch } from "solid-js";
import type { UiTranslator } from "../../../i18n/index.js";
import type { GrantLifetime } from "../../../panel/view-models/grant-lifetime.js";
import { useT } from "../i18n/context.jsx";
import { TextField } from "../primitives/text-field/index.jsx";
import { SegmentedChoice } from "../settings/segmented-choice.jsx";

function today() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

export function lifetimeError(value: GrantLifetime) {
  if (value.kind === "until" && (value.at < today() || new Date(`${value.at}T00:00:00Z`).toJSON()?.split("T")[0] !== value.at))
    return "access-lifetime-date-error" as const;
  if (value.kind === "inactive" && (!Number.isInteger(value.days) || value.days < 1 || value.days > 3650))
    return "access-lifetime-days-error" as const;
}

export function lifetimeLabel(t: UiTranslator, value: GrantLifetime) {
  switch (value.kind) {
    case "never": return t("access-lifetime-label-never");
    case "until": return t("access-lifetime-label-until", { date: value.at });
    case "inactive": return t("access-lifetime-label-inactive", { days: value.days });
  }
}

const kinds = ["never", "until", "inactive"] as const;

/** `kinds` narrows the offered choices to what the host enforces. */
export function LifetimeChoice(props: {
  value: GrantLifetime; onChange: (value: GrantLifetime) => void; kinds?: readonly GrantLifetime["kind"][];
}) {
  const t = useT();
  const message = () => { const key = lifetimeError(props.value); return key && t(key); };

  return (
    <div class="hx-flow__stack">
      <SegmentedChoice label={t("access-lifetime")} options={(props.kinds ?? kinds).map(value => ({ value, label: t(`access-lifetime-${value}`) }))} value={props.value.kind} onChange={kind => {
        props.onChange(kind === "until" ? { kind, at: today() } : kind === "inactive" ? { kind, days: 90 } : { kind });
      }} />
      <Switch>
        <Match when={props.value.kind === "until" && props.value}>{value => (
          <TextField type="date" label={t("access-lifetime-date")} min={today()} value={value().at}
            error={message()} onInput={event => props.onChange({ kind: "until", at: event.currentTarget.value })} />
        )}</Match>
        <Match when={props.value.kind === "inactive" && props.value}>{value => (
          <TextField type="number" inputMode="numeric" label={t("access-lifetime-days")} min={1} max={3650} step={1}
            value={Number.isNaN(value().days) ? "" : value().days} error={message()}
            onInput={event => props.onChange({ kind: "inactive", days: event.currentTarget.valueAsNumber })} />
        )}</Match>
      </Switch>
    </div>
  );
}
