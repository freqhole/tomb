import { useT } from "../../i18n/context.jsx";
import { Tooltip } from "../../primitives/tooltip/index.jsx";

const sealAppearance = {
  ready: { icon: "lock", tone: "accent", blocked: false },
  classical: { icon: "lock", tone: "accent", blocked: false },
  waiting: { icon: "clock", tone: "warning", blocked: false },
  "catching-up": { icon: "clock", tone: "warning", blocked: false },
  // a restored friend who has not confirmed yet: messages queue here until they do.
  confirming: { icon: "clock", tone: "neutral", blocked: false },
  "state-unreported": { icon: "question", tone: "neutral", blocked: false },
  checking: { icon: "clock", tone: "neutral", blocked: true },
  unavailable: { icon: "blocked", tone: "danger", blocked: true },
  "group-unavailable": { icon: "blocked", tone: "danger", blocked: true },
  "not-friends": { icon: "blocked", tone: "danger", blocked: true },
} as const;

export type ChatSealStatus = keyof typeof sealAppearance;

export function isChatSealBlocked(status: ChatSealStatus | undefined): boolean {
  return status !== undefined && sealAppearance[status].blocked;
}

const paths = {
  lock: "M6 7V5a4 4 0 0 1 8 0v2M4 7h12v10H4zM10 11v2",
  clock: "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM10 5v5l3 2",
  question: "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM8 7a2 2 0 1 1 3 2l-1 1v1m0 3h.01",
  blocked: "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM4.5 4.5l11 11",
} satisfies Record<(typeof sealAppearance)[ChatSealStatus]["icon"], string>;

export function ChatSealIndicator(props: { status: ChatSealStatus; descriptionId: string }) {
  const t = useT();
  const appearance = () => sealAppearance[props.status];
  const description = () => props.status === "state-unreported"
    ? t("chat-seal-lock-unreported") : t(`chat-seal-${props.status}`);
  return <>
    <Tooltip variant="ghost" data-icon-only class="hx-chat-composer__seal"
      data-tone={appearance().tone} aria-label={description()} description={description()}>
      <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
        <path d={paths[appearance().icon]} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </Tooltip>
    <span id={props.descriptionId} class="hx-chat-composer__seal-description" role="status">{description()}</span>
  </>;
}
