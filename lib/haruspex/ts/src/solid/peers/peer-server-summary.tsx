import { Show, type JSX } from "solid-js";
import type { PeerServerInfo } from "../../flows/add-peer/types.js";
import { useT } from "../ui/i18n/context.jsx";

export interface PeerServerSummaryProps {
  info: Pick<PeerServerInfo, "name" | "description"> & {
    version?: PeerServerInfo["version"] | null;
  };
  p2p?: boolean;
  image?: JSX.Element;
  classes?: Partial<
    Record<"container" | "row" | "image" | "body" | "name" | "description" | "version", string>
  >;
}

export function PeerServerSummary(props: PeerServerSummaryProps) {
  const t = useT();
  return (
    <div class={props.classes?.container}>
      <div class={props.classes?.row}>
        <Show when={props.image}>
          {(image) => (
            <Show when={props.classes?.image} fallback={image()}>
              <div class={props.classes?.image}>{image()}</div>
            </Show>
          )}
        </Show>
        <div class={props.classes?.body}>
          <p class={props.classes?.name}>{props.info.name}</p>
          <Show when={props.info.description}>
            <p class={props.classes?.description}>{props.info.description}</p>
          </Show>
          <Show when={props.p2p || props.info.version}>
            <p class={props.classes?.version}>
              <Show when={props.p2p}>{t("peer-server-p2p")}</Show>
              <Show when={props.info.version}>
                {(version) => (
                  <>
                    <Show when={props.p2p}> • </Show>
                    {t("peer-server-version", { version: version() })}
                  </>
                )}
              </Show>
            </p>
          </Show>
        </div>
      </div>
    </div>
  );
}
