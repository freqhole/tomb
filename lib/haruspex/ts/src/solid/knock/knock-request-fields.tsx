import { useT } from "../ui/i18n/context.jsx";

export interface KnockRequestFieldsProps {
  idPrefix: string;
  initialUsername?: string;
  scope?: "group";
  /** what is being asked for (an app or a group); the message hint names its admin. */
  resource?: string;
  /** omit to let the textarea manage its own value. */
  message?: string;
  onMessageChange?(message: string): void;
  /** optional textarea input limit; the caller still owns validation. */
  maxMessageLength?: number;
  classes?: Partial<Record<"container" | "description" | "label" | "input" | "message", string>>;
}

export function KnockRequestFields(props: KnockRequestFieldsProps) {
  const t = useT();
  return (
    <div class={props.classes?.container}>
      <p class={props.classes?.description}>{t(props.scope === "group" ? "directory-knock-description" : "knock-request-description")}</p>
      <div>
        <label for={`${props.idPrefix}-username`} class={props.classes?.label}>
          {t("knock-request-name")}
        </label>
        <input
          id={`${props.idPrefix}-username`}
          type="text"
          name="username"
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
          name="message"
          value={props.message ?? ""}
          onInput={(event) => props.onMessageChange?.(event.currentTarget.value)}
          maxLength={props.maxMessageLength}
          placeholder={props.resource ? t("knock-request-message-placeholder-named", { name: props.resource }) : t("knock-request-message-placeholder")}
          rows={3}
          class={props.classes?.message}
        />
      </div>
    </div>
  );
}
