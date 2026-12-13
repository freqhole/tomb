import { defaultUiTranslator, type UiTranslator } from "../i18n/index.js";

export interface KnockRequestFieldsProps {
  idPrefix: string;
  initialUsername?: string;
  translate?: UiTranslator;
  classes?: Partial<Record<"container" | "description" | "label" | "input" | "message", string>>;
}

export function KnockRequestFields(props: KnockRequestFieldsProps) {
  const t = props.translate ?? defaultUiTranslator;
  return (
    <div class={props.classes?.container}>
      <p class={props.classes?.description}>{t("knock-request-description")}</p>
      <div>
        <label for={`${props.idPrefix}-username`} class={props.classes?.label}>
          {t("knock-request-name")}
        </label>
        <input
          id={`${props.idPrefix}-username`}
          type="text"
          value={props.initialUsername ?? ""}
          placeholder={t("knock-request-name-placeholder")}
          class={props.classes?.input}
        />
      </div>
      <div>
        <label for={`${props.idPrefix}-message`} class={props.classes?.label}>
          {t("knock-request-message")}
        </label>
        <textarea
          id={`${props.idPrefix}-message`}
          placeholder={t("knock-request-message-placeholder")}
          rows={3}
          class={props.classes?.message}
        />
      </div>
    </div>
  );
}
