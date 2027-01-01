import { children, createUniqueId, Show, type JSX } from "solid-js";
import { useT } from "../../i18n/context.jsx";
import { Button, Heading, Icon } from "../../primitives/index.js";

export interface AccordionSectionProps {
  title: JSX.Element;
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  count?: number;
  countLabel?: string;
  maxCount?: number;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  disabled?: boolean;
  tabIndex?: number;
  /** names the section by its title, so it is a landmark region. */
  region?: boolean;
  /** controls at the end of the header row, outside the toggle. */
  actions?: JSX.Element;
  children?: JSX.Element;
}

export function AccordionSection(props: AccordionSectionProps) {
  const t = useT();
  const id = createUniqueId();
  const count = () => Math.trunc(props.count ?? 0);
  const max = () => Math.max(0, Math.trunc(props.maxCount ?? 99));
  const content = children(() => props.children);
  return <section data-hx-pattern="accordion" aria-labelledby={props.region ? `${id}-title` : undefined}>
    <div data-accordion-header>
    <Heading level={props.headingLevel ?? 2} size="title">
      <Button variant="ghost" aria-expanded={props.expanded} aria-controls={content() != null ? id : undefined}
        disabled={props.disabled} tabIndex={props.tabIndex}
        onClick={() => props.onExpandedChange(!props.expanded)}>
        <Icon name={props.expanded ? "chevron-down" : "chevron-right"} />
        <span id={`${id}-title`} data-accordion-title>{props.title}</span>
        <Show when={count() > 0}>
          {/* a plain dimmed tally, not a notification badge. */}
          <span data-accordion-count>
            <span aria-hidden="true">({count() > max() ? t("primitives-count-capped", { max: max() }) : count()})</span>
            <span data-visually-hidden>{props.countLabel ?? t("primitives-count-exact", { count: count() })}</span>
          </span>
        </Show>
      </Button>
    </Heading>
    <Show when={props.actions}>{props.actions}</Show>
    </div>
    <Show when={content() != null}><div id={id} hidden={!props.expanded}>{content()}</div></Show>
  </section>;
}
