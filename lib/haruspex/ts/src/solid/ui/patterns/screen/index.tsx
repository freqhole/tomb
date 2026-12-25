import { createUniqueId, Show, type JSX } from "solid-js";
import { BackButton, Button, Heading, Inline } from "../../primitives/index.js";

export interface ScreenProps {
  title: JSX.Element;
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  onBack?: () => void;
  backLabel?: string;
  actions?: JSX.Element;
  stickyTop?: JSX.Element;
  stickyBottom?: JSX.Element;
  children?: JSX.Element;
  class?: string;
}

export interface SheetProps extends Omit<ScreenProps, "stickyBottom"> {
  cancelLabel: string;
  submitLabel: string;
  onCancel: () => void;
  onSubmit: () => void;
  submitting?: boolean;
  submitDisabled?: boolean;
}

export function Screen(props: ScreenProps) {
  const id = createUniqueId();
  return <section data-hx-pattern="screen" class={props.class} aria-labelledby={id}>
    <header data-screen-header>
      <Show when={props.onBack}><BackButton label={props.backLabel} onClick={props.onBack} /></Show>
      <Heading id={id} level={props.headingLevel ?? 2} size="title">{props.title}</Heading>
      {props.actions}
    </header>
    {props.stickyTop}
    <div data-screen-body role="group" aria-labelledby={id} tabIndex={0}>{props.children}</div>
    {props.stickyBottom}
  </section>;
}

export function Sheet(props: SheetProps) {
  const form = createUniqueId();
  return <Screen {...props} stickyBottom={<footer data-sheet-footer>
    <Inline gap="sm">
      <Button variant="ghost" onClick={props.onCancel}>{props.cancelLabel}</Button>
      <Button form={form} type="submit" variant="primary" disabled={props.submitDisabled} loading={props.submitting}>
        {props.submitLabel}
      </Button>
    </Inline>
  </footer>}>
    <form id={form} onSubmit={event => {
      event.preventDefault();
      if (!props.submitDisabled && !props.submitting) props.onSubmit();
    }}>{props.children}</form>
  </Screen>;
}
