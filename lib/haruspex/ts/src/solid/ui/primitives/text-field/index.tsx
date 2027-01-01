import { createUniqueId, Show, splitProps, type JSX } from "solid-js";

export interface TextFieldProps extends Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "prefix"> {
  label: string;
  hideLabel?: boolean;
  prefix?: JSX.Element;
  suffix?: JSX.Element;
  error?: string;
  type?: "text" | "search" | "email" | "password" | "tel" | "url" | "date" | "number";
}

export function TextField(props: TextFieldProps) {
  const uid = createUniqueId();
  const [local, input] = splitProps(props, ["label", "hideLabel", "prefix", "suffix", "error", "id", "type", "aria-describedby", "aria-invalid"]);
  const id = () => local.id ?? uid;
  const errorId = () => `${id()}-error`;
  return <div data-hxp="text-field">
    <label for={id()} data-visually-hidden={local.hideLabel ? "" : undefined}>{local.label}</label>
    <div data-field-control data-invalid={local.error ? "" : undefined}>
      {local.prefix}
      <input {...input} id={id()} type={local.type ?? "text"} aria-invalid={local.error ? true : local["aria-invalid"]}
        aria-describedby={[local["aria-describedby"], local.error && errorId()].filter(Boolean).join(" ") || undefined} />
      {local.suffix}
    </div>
    <Show when={local.error}><div data-field-error id={errorId()}>{local.error}</div></Show>
  </div>;
}
