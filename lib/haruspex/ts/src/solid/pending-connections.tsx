import { For, Show, type Component } from "solid-js";
import type { PendingRemote, PendingRemoteStage } from "../flows/add-peer/types.js";
import { defaultUiTranslator, type MessageKey, type UiTranslator } from "../i18n/index.js";

const stageKeys = {
  testing: "peer-pending-testing",
  connected: "peer-pending-connected",
  failed: "peer-pending-failed",
  knock_pending: "peer-pending-waiting",
  knock_accepted: "peer-pending-accepted",
  knock_rejected: "peer-pending-rejected",
} as const satisfies Record<PendingRemoteStage, MessageKey>;

export type PendingConnectionsClasses = Partial<
  Record<
    | "section"
    | "title"
    | "empty"
    | "list"
    | "row"
    | "selection"
    | "image"
    | "fallback"
    | "imageContent"
    | "body"
    | "name"
    | "status"
    | "error"
    | "actions"
    | "action",
    string
  >
>;

export interface PendingConnectionImageProps {
  pending: PendingRemote;
  class?: string;
  fallbackClass?: string;
  imageClass?: string;
}

function PendingImage(props: PendingConnectionImageProps) {
  return (
    <div class={props.class}>
      <Show
        when={props.pending.server_image_data}
        fallback={
          <div class={props.fallbackClass}>
            <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="1.5"
                d="M5 12h14M12 5l7 7-7 7"
              />
            </svg>
          </div>
        }
      >
        <img
          src={`data:${props.pending.server_image_type || "image/png"};base64,${props.pending.server_image_data}`}
          alt=""
          width="40"
          height="40"
          class={props.imageClass}
        />
      </Show>
    </div>
  );
}

export interface PendingConnectionsProps {
  pending: PendingRemote[];
  /** text to display when there are no connections; omit to hide the section. */
  emptyText?: string;
  onSelect(pending: PendingRemote): void;
  onRetry(pending: PendingRemote): void;
  onRemove(pending: PendingRemote): void;
  translate?: UiTranslator;
  classes?: PendingConnectionsClasses;
  Image?: Component<PendingConnectionImageProps>;
}

/** presentation only; selection, retry and persistence policy belong to the caller. */
export function PendingConnections(props: PendingConnectionsProps) {
  const t = props.translate ?? defaultUiTranslator;
  const Image = props.Image ?? PendingImage;
  return (
    <Show when={props.pending.length > 0 || props.emptyText}>
      <section class={props.classes?.section}>
        <h3 class={props.classes?.title}>{t("peer-pending-title")}</h3>
        <div class={props.classes?.list}>
          <For each={props.pending} fallback={<p class={props.classes?.empty}>{props.emptyText}</p>}>
            {(pending) => (
              <div class={props.classes?.row}>
                <button
                  type="button"
                  class={props.classes?.selection}
                  onClick={() => props.onSelect(pending)}
                >
                  <Image
                    pending={pending}
                    class={props.classes?.image}
                    fallbackClass={props.classes?.fallback}
                    imageClass={props.classes?.imageContent}
                  />
                  <span class={props.classes?.body}>
                    <span class={props.classes?.name}>
                      {pending.server_name || pending.peer_addr.slice(0, 16) + "..."}
                    </span>
                    <span class={props.classes?.status}>
                      <span class={pending.stage === "failed" ? props.classes?.error : undefined}>
                        {t(stageKeys[pending.stage])}
                      </span>
                    </span>
                    <Show when={pending.stage === "failed" && pending.error_message}>
                      <span class={props.classes?.error} title={pending.error_message ?? undefined}>
                        {pending.error_message}
                      </span>
                    </Show>
                  </span>
                </button>
                <div class={props.classes?.actions}>
                  <button
                    type="button"
                    class={props.classes?.action}
                    onClick={() => props.onRetry(pending)}
                    title={t(
                      pending.stage === "connected"
                        ? "peer-pending-continue"
                        : pending.stage === "failed" || pending.stage === "testing"
                          ? "peer-pending-retry"
                          : "peer-pending-check",
                    )}
                    disabled={pending.stage === "testing"}
                  >
                    <svg
                      width="16"
                      height="16"
                      classList={{ "animate-spin": pending.stage === "testing" }}
                      style={{ "animation-direction": "reverse" }}
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="2"
                        d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    class={props.classes?.action}
                    onClick={() => props.onRemove(pending)}
                    title={t("peer-pending-remove")}
                  >
                    <svg
                      width="16"
                      height="16"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="2"
                        d="M6 18L18 6M6 6l12 12"
                      />
                    </svg>
                  </button>
                </div>
              </div>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}
